import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LAUNCHABLE_AGENTS } from "../../src/lib/agentCatalog";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined), emit: vi.fn() }));

type SettingsStore = typeof import("../../src/stores/settingsStore").useSettingsStore;
type AccountStore = typeof import("../../src/stores/accountAutoSwitchStore").useAccountAutoSwitchStore;

// Each module instance is a real store in a separate window. Storage events
// are queued (as in a browser), so a writer can deliberately remain stale.
class WindowStorage extends EventTarget implements Storage {
  private cache: Map<string, string> | null;
  constructor(private shared: SharedStorage) {
    super();
    this.cache = shared.deferReads ? new Map(shared.data) : null;
  }
  refresh() { if (this.cache) this.cache = new Map(this.shared.data); }
  get length() { return this.shared.data.size; }
  clear() { this.shared.data.clear(); }
  key(index: number) { return [...this.shared.data.keys()][index] ?? null; }
  getItem(key: string) { return (this.cache ?? this.shared.data).get(key) ?? null; }
  removeItem(key: string) { this.shared.data.delete(key); }
  setItem(key: string, value: string) {
    const oldValue = this.getItem(key);
    this.shared.writes++;
    this.shared.data.set(key, value);
    this.cache?.set(key, value);
    if (oldValue !== value) {
      for (const recipient of this.shared.windows) {
        if (recipient !== this) this.shared.events.push({ recipient, key, oldValue, newValue: value });
      }
    }
  }
}

class SharedStorage {
  deferReads = false;
  data = new Map<string, string>();
  writes = 0;
  windows: WindowStorage[] = [];
  events: { recipient: WindowStorage; key: string; oldValue: string | null; newValue: string }[] = [];
  open() {
    const storage = new WindowStorage(this);
    this.windows.push(storage);
    vi.stubGlobal("window", Object.assign(storage, { localStorage: storage }));
    vi.stubGlobal("localStorage", storage);
    return storage;
  }
  deliver() {
    let delivered = 0;
    while (this.events.length) {
      if (++delivered > 30) throw new Error("storage event feedback loop");
      const { recipient, ...detail } = this.events.shift()!;
      recipient.refresh();
      const event = Object.assign(new Event("storage"), detail, { storageArea: recipient });
      recipient.dispatchEvent(event);
    }
    return delivered;
  }
  saved(key = "mycmux-settings") { return JSON.parse(this.data.get(key)!); }
}

let shared: SharedStorage;
beforeEach(() => {
  shared = new SharedStorage();
  vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Windows NT 10.0" });
});
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

async function settings(): Promise<SettingsStore> {
  shared.open();
  vi.resetModules();
  return (await import("../../src/stores/settingsStore")).useSettingsStore;
}
async function accounts(): Promise<AccountStore> {
  shared.open();
  vi.resetModules();
  return (await import("../../src/stores/accountAutoSwitchStore")).useAccountAutoSwitchStore;
}

describe("real settings stores sharing localStorage", () => {
  it("preserves a saved user choice when stale main completes its initial probe", async () => {
    const main = await settings(), child = await settings();
    child.getState().setAgentServiceVisible("claude", false);
    expect(main.getState().agentServiceVisibility).toEqual({});
    const installed = Object.fromEntries(LAUNCHABLE_AGENTS.map(({ target }) => [target, false]));
    main.getState().initializeDetectedAgentServices({ status: "success", installed });
    expect(shared.saved().state.agentServiceVisibility).toEqual({ ...installed, claude: false, codex: true });
    const writes = shared.writes;
    shared.deliver();
    expect(main.getState().agentServiceVisibility.claude).toBe(false);
    expect(child.getState().agentServiceVisibility.claude).toBe(false);
    expect(shared.writes).toBe(writes);
  });

  it("preserves another window's toggle when stale B writes a different service", async () => {
    const a = await settings(), b = await settings();
    a.getState().setAgentServiceVisible("hermes", false);
    expect(b.getState().agentServiceVisibility).toEqual({});
    b.getState().setAgentServiceVisible("omp", false);
    expect(shared.saved().state.agentServiceVisibility).toEqual({ hermes: false, omp: false });
    const writes = shared.writes;
    shared.deliver();
    expect(a.getState().agentServiceVisibility).toEqual({ hermes: false, omp: false });
    expect(b.getState().agentServiceVisibility).toEqual({ hermes: false, omp: false });
    expect(shared.writes).toBe(writes);
  });

  it("persists an explicit same-key choice even when it matches the stale local value", async () => {
    const a = await settings(), b = await settings();
    a.getState().setAgentServiceVisible("hermes", false);
    shared.deliver();
    b.getState().setAgentServiceVisible("hermes", true);
    expect(a.getState().agentServiceVisibility.hermes).toBe(false);
    a.getState().setAgentServiceVisible("hermes", false);
    expect(shared.saved().state.agentServiceVisibility.hermes).toBe(false);
    shared.deliver();
    expect(b.getState().agentServiceVisibility.hermes).toBe(false);
  });

  it("does not rewrite complete saved service keys before storage events arrive", async () => {
    const main = await settings(), child = await settings();
    for (const { target } of LAUNCHABLE_AGENTS) child.getState().setAgentServiceVisible(target, false);
    const writes = shared.writes;
    const installed = Object.fromEntries(LAUNCHABLE_AGENTS.map(({ target }) => [target, true]));
    main.getState().initializeDetectedAgentServices({ status: "success", installed });
    expect(shared.writes).toBe(writes);
    expect(shared.saved().state.agentServiceVisibility).toEqual(Object.fromEntries(LAUNCHABLE_AGENTS.map(({ target }) => [target, false])));
  });

  it("syncs per-service choices between windows without a write echo", async () => {
    const a = await settings(), b = await settings();
    a.getState().setAgentServiceVisible("hermes", false);
    const writes = shared.writes;
    shared.deliver();
    expect(b.getState().agentServiceVisibility).toEqual({ hermes: false });
    expect(shared.writes).toBe(writes);
    b.getState().setAgentServiceVisible("codex", false);
    shared.deliver();
    expect(a.getState().agentServiceVisibility).toEqual({ hermes: false, codex: false });
    expect(shared.writes).toBe(writes + 1);
  });

  it.each(["AI boot", "PREFERENCE", "another setting"])("keeps A's change when stale B writes %s", async (path) => {
    const a = await settings(), b = await settings();
    a.getState().setShowSplitDownButton(true);
    expect(b.getState().showSplitDownButton).toBe(false);
    if (path === "AI boot") b.setState({ autoPaneNamingEnabled: false, replyDraftSuggestionsEnabled: true,
      aiFeatureSettingsDataJsonMigrationComplete: true });
    else if (path === "PREFERENCE") b.setState({ nativePaneTearoutEnabled: true });
    else b.getState().setNotificationsEnabled(false);
    expect(shared.saved().state.showSplitDownButton).toBe(true);
    if (path === "AI boot") expect(shared.saved().state.replyDraftSuggestionsEnabled).toBe(true);
    if (path === "another setting") expect(shared.saved().state.notificationsEnabled).toBe(false);
  });

  it("keeps Mac OFF when an ON spare writes its AI boot fields", async () => {
    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh; Intel Mac OS X" });
    const a = await settings(), b = await settings();
    expect(b.getState().macNativePaneTearoutEnabled).toBe(true);
    a.getState().setNativePaneTearoutEnabled(false);
    b.setState({ autoPaneNamingEnabled: false, replyDraftSuggestionsEnabled: true,
      aiFeatureSettingsDataJsonMigrationComplete: true });
    expect(shared.saved().state).toMatchObject({ nativePaneTearoutEnabled: false,
      macNativePaneTearoutEnabled: false, replyDraftSuggestionsEnabled: true });
    const reopened = await settings();
    expect(reopened.getState().nativePaneTearoutEnabled).toBe(false);
    expect(reopened.getState().macNativePaneTearoutEnabled).toBe(false);
  });

  it("rehydrates both windows without extra writes or storage events", async () => {
    const a = await settings(), b = await settings();
    a.getState().setShowSplitDownButton(true);
    b.getState().setNotificationsEnabled(false);
    expect(shared.writes).toBe(2);
    expect(shared.deliver()).toBe(2);
    expect(a.getState().notificationsEnabled).toBe(false);
    expect(b.getState().showSplitDownButton).toBe(true);
    expect(shared.writes).toBe(2);
    a.getState().setShowSplitDownButton(true);
    b.getState().setNotificationsEnabled(false);
    expect(shared.writes).toBe(2);
    expect(shared.deliver()).toBe(0);
  });

  it("S03 preserves hover mode across stale unrelated edits and receives it without echo", async () => {
    const a = await settings(), b = await settings();
    a.getState().setPaneFocusMode("hover");
    b.getState().setNotificationsEnabled(false);
    b.getState().setShowSplitDownButton(true);
    expect(shared.saved()).toMatchObject({ version: 7, state: {
      paneFocusMode: "hover", notificationsEnabled: false, showSplitDownButton: true,
    } });
    const writes = shared.writes;
    shared.deliver();
    expect(a.getState().paneFocusMode).toBe("hover");
    expect(b.getState().paneFocusMode).toBe("hover");
    expect(a.getState().notificationsEnabled).toBe(false);
    expect(shared.writes).toBe(writes);
    b.getState().setPaneFocusMode("click");
    shared.deliver();
    expect(a.getState().paneFocusMode).toBe("click");
    expect(shared.writes).toBe(writes + 1);
  });

  it("S03 receives the mode through the Mac preference path without a storage feedback write", async () => {
    shared.deferReads = true;
    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh" });
    const a = await settings(), b = await settings();
    const { applyExternalStoreUpdate } = await import("../../src/stores/syncedPersist");
    a.getState().setPaneFocusMode("hover");
    applyExternalStoreUpdate(b, { paneFocusMode: "hover" });
    expect(b.getState().paneFocusMode).toBe("hover");
    expect(shared.writes).toBe(1);
    shared.deliver();
    expect(shared.writes).toBe(1);
  });

  it("compares array contents and keeps foreign values across repeated stale writes", async () => {
    const a = await settings(), b = await settings();
    a.getState().setColorAdaptCommands(["custom"]);
    b.getState().setLauncherHiddenIds(["claude"]);
    b.getState().setColorAdaptCommands(["agy"]); // same local contents, new array
    b.getState().setNotificationsEnabled(false);
    expect(shared.saved().state).toMatchObject({ colorAdaptCommands: ["custom"],
      launcherHiddenIds: ["claude"], notificationsEnabled: false });
    expect(shared.writes).toBe(3);
  });

  it("lets the last actual change to the same field win", async () => {
    const a = await settings(), b = await settings();
    a.getState().setColorAdaptCommands(["A"]);
    b.getState().setColorAdaptCommands(["B"]);
    expect(shared.saved().state.colorAdaptCommands).toEqual(["B"]);
  });

  it("does not echo a Mac preference through a spare's lagging WebKit storage cache", async () => {
    shared.deferReads = true;
    vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Macintosh" });
    const a = await settings(), b = await settings();
    const { applyExternalStoreUpdate } = await import("../../src/stores/syncedPersist");
    a.getState().setNativePaneTearoutEnabled(false);
    a.getState().setShowSplitDownButton(true);
    expect(shared.windows[1].getItem("mycmux-settings")).toBe(null);
    applyExternalStoreUpdate(b, { nativePaneTearoutEnabled: false, macNativePaneTearoutEnabled: false });
    expect(b.getState().nativePaneTearoutEnabled).toBe(false);
    expect(shared.saved().state.showSplitDownButton).toBe(true);
    expect(shared.writes).toBe(2);
    shared.deliver();
    expect(b.getState().showSplitDownButton).toBe(true);
    expect(shared.writes).toBe(2);
  });

  it("does not echo a Windows preference and still persists the receiver's next local edit", async () => {
    const a = await settings(), b = await settings();
    const { applyExternalStoreUpdate } = await import("../../src/stores/syncedPersist");
    a.getState().setNativePaneTearoutEnabled(false);
    applyExternalStoreUpdate(b, { nativePaneTearoutEnabled: false });
    expect(shared.writes).toBe(1);
    b.getState().setShowSplitDownButton(true);
    expect(shared.saved().state).toMatchObject({ nativePaneTearoutEnabled: false, showSplitDownButton: true });
    expect(shared.writes).toBe(2);
  });

  it.each(["MacIntel", "Win32"])("keeps defaults and version-6 migration on %s", async (platform) => {
    vi.stubGlobal("navigator", { platform, userAgent: platform === "Win32" ? "Windows NT 10.0" : "Macintosh" });
    const fresh = await settings();
    expect(fresh.getState().nativePaneTearoutEnabled).toBe(true);
    expect(fresh.getState().macNativePaneTearoutEnabled).toBe(true);
    shared.data.set("mycmux-settings", JSON.stringify({ version: 6, state: {
      nativePaneTearoutEnabled: false, macNativePaneTearoutEnabled: false,
      notificationsEnabled: false, futureSetting: { preserved: true },
    } }));
    const migrated = await settings();
    expect(migrated.persist.hasHydrated()).toBe(true);
    expect(migrated.getState().nativePaneTearoutEnabled).toBe(platform === "MacIntel");
    expect(shared.saved().version).toBe(7);
    migrated.getState().setShowSplitDownButton(true);
    expect(shared.saved()).toMatchObject({ version: 7, state: {
      notificationsEnabled: false, futureSetting: { preserved: true }, showSplitDownButton: true,
    } });
    expect(Object.keys(shared.saved()).sort()).toEqual(["state", "version"]);
    expect(typeof migrated.getState().setNotificationsEnabled).toBe("function");
  });

  it("S1R-005: keeps agentServiceVisibility and launcherHiddenIds independent across concurrent windows without dropping Web hidden ids", async () => {
    const a = await settings(), b = await settings();
    a.getState().setAgentServiceVisible("codex", false);
    b.getState().setLauncherHiddenIds(["codex", "web-grok"]);
    expect(a.getState().launcherHiddenIds).toEqual([]);
    // Enabling global Codex before storage delivery must only update agentServiceVisibility,
    // never mutating or partially rewriting another window's launcherHiddenIds.
    a.getState().setAgentServiceVisible("codex", true);
    expect(shared.saved()).toMatchObject({
      version: 7,
      state: {
        agentServiceVisibility: { codex: true },
        launcherHiddenIds: ["codex", "web-grok"],
      },
    });
    shared.deliver();
    expect(a.getState().agentServiceVisibility.codex).toBe(true);
    expect(a.getState().launcherHiddenIds).toEqual(["codex", "web-grok"]);
  });

  it("S1FR-002: preserves both windows' launcherHiddenIds edits in both orders before storage delivery", async () => {
    // 順1: 窓Aが web-grok を非表示化 → 通知到着前に古い窓Bが codex を表示に戻す
    shared.data.set("mycmux-settings", JSON.stringify({
      version: 7,
      state: { launcherHiddenIds: ["codex"], agentServiceVisibility: { codex: true } },
    }));
    const a1 = await settings(), b1 = await settings();
    expect(a1.getState().launcherHiddenIds).toEqual(["codex"]);
    expect(b1.getState().launcherHiddenIds).toEqual(["codex"]);
    a1.getState().setLauncherHiddenIds(["codex", "web-grok"]);
    b1.getState().setLauncherHiddenIds([]);
    expect(shared.saved().state.launcherHiddenIds).toEqual(["web-grok"]);
    shared.deliver();
    expect(a1.getState().launcherHiddenIds).toEqual(["web-grok"]);
    expect(b1.getState().launcherHiddenIds).toEqual(["web-grok"]);

    // 順2 (逆順): 窓Bが codex を表示に戻す → 通知到着前に古い窓Aが web-grok を非表示化する
    shared.data.set("mycmux-settings", JSON.stringify({
      version: 7,
      state: { launcherHiddenIds: ["codex"], agentServiceVisibility: { codex: true } },
    }));
    shared.events.length = 0;
    const a2 = await settings(), b2 = await settings();
    b2.getState().setLauncherHiddenIds([]);
    a2.getState().setLauncherHiddenIds(["codex", "web-grok"]);
    expect(shared.saved().state.launcherHiddenIds).toEqual(["web-grok"]);
    shared.deliver();
    expect(a2.getState().launcherHiddenIds).toEqual(["web-grok"]);
    expect(b2.getState().launcherHiddenIds).toEqual(["web-grok"]);
  });

  it("S1F2R-001: preserves a concurrent window's write committed between this window's sole read and commit (same field and different field)", async () => {
    // 1. 同じ項目 (launcherHiddenIds): 唯一の読み取り直後に別窓が web-grok 非表示を確定しても両方残る
    shared.data.set("mycmux-settings", JSON.stringify({
      version: 7,
      state: { launcherHiddenIds: ["codex"], agentServiceVisibility: { codex: true }, notificationsEnabled: true },
    }));
    const otherSameField = await settings(), actorSameField = await settings();
    const actorPort1 = shared.windows[1];
    const rawGet1 = actorPort1.getItem.bind(actorPort1);
    let injectedSameField = 0;
    const spy1 = vi.spyOn(actorPort1, "getItem").mockImplementationOnce((key) => {
      const value = rawGet1(key);
      injectedSameField++;
      otherSameField.getState().setLauncherHiddenIds(["codex", "web-grok"]);
      expect(shared.saved().state.launcherHiddenIds).toEqual(["codex", "web-grok"]);
      return value;
    });
    actorSameField.getState().setLauncherHiddenIds([]);
    spy1.mockRestore();
    expect(injectedSameField).toBe(1);
    expect(shared.saved().state.launcherHiddenIds).toEqual(["web-grok"]);
    shared.deliver();
    expect(actorSameField.getState().launcherHiddenIds).toEqual(["web-grok"]);
    expect(otherSameField.getState().launcherHiddenIds).toEqual(["web-grok"]);

    // 2. 異なる項目 (notificationsEnabled vs agentServiceVisibility): 読み取り直後に別窓が通知オフを確定してもオンへ巻き戻さない
    shared = new SharedStorage();
    shared.data.set("mycmux-settings", JSON.stringify({
      version: 7,
      state: { launcherHiddenIds: ["codex"], agentServiceVisibility: { codex: true }, notificationsEnabled: true },
    }));
    const otherCrossField = await settings(), actorCrossField = await settings();
    const actorPort2 = shared.windows[1];
    const rawGet2 = actorPort2.getItem.bind(actorPort2);
    let injectedCrossField = 0;
    const spy2 = vi.spyOn(actorPort2, "getItem").mockImplementationOnce((key) => {
      const value = rawGet2(key);
      injectedCrossField++;
      otherCrossField.getState().setNotificationsEnabled(false);
      expect(shared.saved().state.notificationsEnabled).toBe(false);
      return value;
    });
    actorCrossField.getState().setAgentServiceVisible("codex", false);
    spy2.mockRestore();
    expect(injectedCrossField).toBe(1);
    expect(shared.saved().state.notificationsEnabled).toBe(false);
    expect(shared.saved().state.agentServiceVisibility).toEqual({ codex: false });
    shared.deliver();
    expect(actorCrossField.getState().notificationsEnabled).toBe(false);
    expect(otherCrossField.getState().agentServiceVisibility).toEqual({ codex: false });
  });

  it("S1F2R-002: preserves per-ID launcherHiddenIds choices across lagging-cache windows in both orders and after a legacy full-array write", async () => {
    // 同じ版の2窓で読み取りキャッシュが遅延 (deferReads = true) していても正順・逆順とも両方の選択が残る
    for (const reverse of [false, true]) {
      shared = new SharedStorage();
      shared.deferReads = true;
      shared.data.set("mycmux-settings", JSON.stringify({
        version: 7,
        state: { launcherHiddenIds: ["codex"], agentServiceVisibility: { codex: true } },
      }));
      const winWeb = await settings(), winCodex = await settings();
      if (!reverse) {
        winWeb.getState().setLauncherHiddenIds(["codex", "web-grok"]);
        expect(shared.windows[1].getItem("mycmux-settings")).toContain('"launcherHiddenIds":["codex"]');
        winCodex.getState().setLauncherHiddenIds([]);
      } else {
        winCodex.getState().setLauncherHiddenIds([]);
        expect(shared.windows[0].getItem("mycmux-settings")).toContain('"launcherHiddenIds":["codex"]');
        winWeb.getState().setLauncherHiddenIds(["codex", "web-grok"]);
      }
      expect(shared.saved().state.launcherHiddenIds).toEqual(["web-grok"]);
      shared.deliver();
      expect(winWeb.getState().launcherHiddenIds).toEqual(["web-grok"]);
      expect(winCodex.getState().launcherHiddenIds).toEqual(["web-grok"]);
    }

    // 旧版の全配列保存 (["codex"] -> []) が先に確定し通知未達の状態で新版が Web 非表示を追加する順序でも両方残る
    shared = new SharedStorage();
    shared.data.set("mycmux-settings", JSON.stringify({
      version: 7,
      state: { launcherHiddenIds: ["codex"], agentServiceVisibility: { codex: true } },
    }));
    const fresh = await settings();
    shared.data.set("mycmux-settings", JSON.stringify({
      version: 7,
      state: { launcherHiddenIds: [], agentServiceVisibility: { codex: true } },
    }));
    fresh.getState().setLauncherHiddenIds(["codex", "web-grok"]);
    expect(shared.saved().version).toBe(7);
    expect(shared.saved().state.launcherHiddenIds).toEqual(["web-grok"]);
  });

  it("ignores unrelated keys and another storage area", async () => {
    const a = await settings(), b = await settings();
    a.getState().setShowSplitDownButton(true);
    const target = shared.windows[1];
    target.dispatchEvent(Object.assign(new Event("storage"), { key: "another-key", storageArea: target }));
    target.dispatchEvent(Object.assign(new Event("storage"), { key: "mycmux-settings", storageArea: {} }));
    expect(b.getState().showSplitDownButton).toBe(false);
    shared.deliver();
    expect(b.getState().showSplitDownButton).toBe(true);
  });
});

describe("real account auto-switch stores sharing localStorage", () => {
  const key = "mycmux-account-auto-switch";
  it("keeps an enable change when a stale window changes excluded targets or status", async () => {
    const a = await accounts(), b = await accounts();
    a.getState().setEnabled("claude", true);
    b.getState().setTargetIncluded("codex", "excluded", false);
    b.setState({ status: { codex: "test status" } });
    expect(shared.saved(key).state).toMatchObject({ enabled: { claude: true },
      excludedTargets: { codex: ["excluded"] } });
    expect(shared.writes).toBe(2);
    expect(shared.deliver()).toBe(2);
    expect(a.getState().excludedTargets.codex).toEqual(["excluded"]);
    expect(b.getState().enabled.claude).toBe(true);
    expect(b.getState().status.codex).toBe("test status");
    expect(shared.writes).toBe(2);
    expect(Object.keys(shared.saved(key).state).sort()).toEqual(["attempts", "enabled", "excludedTargets"]);
  });

  it("compares object contents rather than references or object key order", async () => {
    const a = await accounts(), b = await accounts();
    a.getState().setEnabled("claude", true);
    b.setState({ enabled: { grok: false, codex: false, claude: false } });
    b.setState({ attempts: { codex: { source: "one", target: "two", at: 123 } } });
    expect(shared.saved(key).state.enabled.claude).toBe(true);
    expect(shared.saved(key).state.attempts.codex.at).toBe(123);
    expect(shared.writes).toBe(2);
    const reopened = await accounts();
    expect(reopened.getState().enabled.claude).toBe(true);
    expect(reopened.getState().attempts.codex.at).toBe(123);
  });

  it("hydrates saves from before excluded targets existed with the original merge", async () => {
    shared.data.set(key, JSON.stringify({ version: 0, state: {
      enabled: { claude: true, codex: false, grok: false }, attempts: {},
    } }));
    const a = await accounts();
    expect(a.getState().excludedTargets).toEqual({ claude: [], codex: [], grok: [] });
    a.getState().setTargetIncluded("claude", "target", false);
    expect(shared.saved(key).version).toBe(0);
    expect(shared.saved(key).state.excludedTargets.claude).toEqual(["target"]);
  });
});
