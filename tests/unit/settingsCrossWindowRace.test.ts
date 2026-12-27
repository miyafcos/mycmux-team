import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args?: { receipt?: TestOperation }) =>
    command === "settings_writer_window" ? (args?.receipt ? exchange(args.receipt) : roles.writer) : undefined),
  Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => undefined), emit: vi.fn() }));

// P1-R0918-007 (K1/K2) and P1-R0918-013 (K13).
//
// A real mycmux window is a separate WebView: its syncedPersist coordinator
// lives in its own globalThis, its localStorage read can lag behind a peer's
// write, and a peer's BroadcastChannel notice arrives later. The older suite
// (settingsStorageSync.test.ts) shares one coordinator between "windows", which
// hides the lost update. Here every window gets its own coordinator and the
// notices are queued by hand, so a stale-based save really happens.

type SettingsStore = typeof import("../../src/stores/settingsStore").useSettingsStore;
const roles = vi.hoisted(() => ({ main: true, label: "main", writer: "main" }));
vi.mock("../../src/lib/windowContext", async original => ({
  ...await original<typeof import("../../src/lib/windowContext")>(), isMainWindow: () => roles.main, windowLabel: () => roles.label,
}));
const COORDINATOR_KEY = Symbol.for("mycmux.syncedPersistCoordinator");
const NAME = "mycmux-settings";

type TestOperation = { op: string; id: string; result?: boolean | null; list?: unknown[] };
let confirmed: unknown[] | null, active: string | null;
const requests = new Map<string, { deadline: number; result?: boolean | null }>();
function exchange({ op, id, result, list }: TestOperation) {
  const reply = (status: string, value?: boolean | null) => ({ writer: roles.writer, status, value, list: confirmed });
  if (op === "open") requests.set(id, { deadline: Date.now() + 10000 });
  const request = requests.get(id);
  if (!request) return reply("failed");
  if (op === "begin" && active === null && request.result === undefined && Date.now() < request.deadline) {
    active = id; return reply("apply");
  }
  if (op === "finish" && active === id) {
    request.result = result ?? null;
    if (list) confirmed = structuredClone(list);
    active = null;
  }
  if (op === "poll") {
    if (request.result !== undefined) {
      requests.delete(id);
      return reply(request.result === null ? "failed" : "done", request.result);
    }
    if (active !== id && Date.now() >= request.deadline) {
      requests.delete(id); return reply("expired");
    }
  }
  return reply("waiting");
}

class Bus {
  channels: FakeChannel[] = [];
  queue: { to: FakeChannel; data: unknown }[] = [];
}
let bus: Bus;

class FakeChannel {
  onmessage: ((event: MessageEvent) => void) | null = null;
  constructor(public name: string) { bus.channels.push(this); }
  postMessage(data: unknown) {
    for (const to of bus.channels) {
      if (to !== this && to.name === this.name) bus.queue.push({ to, data: JSON.parse(JSON.stringify(data)) });
    }
  }
  close() { this.onmessage = null; bus.channels = bus.channels.filter((c) => c !== this); }
  unref() {}
}

class WindowStorage extends EventTarget implements Storage {
  cache: Map<string, string>;
  constructor(private shared: SharedStorage) {
    super();
    this.cache = new Map(shared.data);
  }
  refresh() { this.cache = new Map(this.shared.data); }
  get length() { return this.shared.data.size; }
  clear() { this.shared.data.clear(); }
  key(index: number) { return [...this.shared.data.keys()][index] ?? null; }
  // Reads come from this window's own cache, which only refreshes on delivery.
  getItem(key: string) { return this.cache.get(key) ?? null; }
  removeItem(key: string) { this.shared.data.delete(key); this.cache.delete(key); }
  setItem(key: string, value: string) {
    const oldValue = this.getItem(key);
    this.shared.data.set(key, value);
    this.cache.set(key, value);
    if (oldValue !== value) {
      for (const recipient of this.shared.windows) {
        if (recipient !== this) this.shared.events.push({ recipient, key, oldValue, newValue: value });
      }
    }
  }
}

class SharedStorage {
  data = new Map<string, string>();
  windows: WindowStorage[] = [];
  events: { recipient: WindowStorage; key: string; oldValue: string | null; newValue: string }[] = [];
  saved() { return JSON.parse(this.data.get(NAME)!); }
}

interface Win { store: SettingsStore; coordinator: unknown; storage: WindowStorage; channels: FakeChannel[] }
let shared: SharedStorage;
const wins: Win[] = [];

beforeEach(() => {
  roles.writer = "main";
  confirmed = null; active = null; requests.clear();
  shared = new SharedStorage();
  bus = new Bus();
  wins.length = 0;
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Windows NT 10.0" });
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as Record<symbol, unknown>)[COORDINATOR_KEY];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function openWindow(main = true, label = main ? "main" : "mycmux-w1"): Promise<Win> {
  roles.main = main;
  roles.label = label;
  const storage = new WindowStorage(shared);
  shared.windows.push(storage);
  vi.stubGlobal("window", Object.assign(storage, { localStorage: storage, __TAURI_INTERNALS__: {} }));
  vi.stubGlobal("localStorage", storage);
  vi.resetModules();
  delete (globalThis as Record<symbol, unknown>)[COORDINATOR_KEY];
  const firstChannel = bus.channels.length;
  const store = (await import("../../src/stores/settingsStore")).useSettingsStore;
  const win = { store, storage, channels: bus.channels.slice(firstChannel), coordinator: (globalThis as Record<symbol, unknown>)[COORDINATOR_KEY] };
  wins.push(win);
  return win;
}

/** Run one window's action against that window's own coordinator. */
function inWindow<R>(win: Win, action: () => R): R {
  (globalThis as Record<symbol, unknown>)[COORDINATOR_KEY] = win.coordinator;
  return action();
}

/** Deliver every queued notice and storage event until the windows are quiet. */
function settle() {
  for (let round = 0; round < 40; round++) {
    if (!bus.queue.length && !shared.events.length) return;
    while (bus.queue.length) {
      const { to, data } = bus.queue.shift()!;
      to.onmessage?.({ data } as MessageEvent);
    }
    while (shared.events.length) {
      const { recipient, ...detail } = shared.events.shift()!;
      recipient.refresh();
      recipient.dispatchEvent(Object.assign(new Event("storage"), detail, { storageArea: recipient }));
    }
  }
  throw new Error("windows did not settle");
}

async function settleActions(writer: Win) {
  // Resolve the native owner lookup, then the addressed write and its receipt.
  await inWindow(writer, async () => {
    for (let phase = 0; phase < 3; phase++) {
      await new Promise(resolve => setTimeout(resolve, 0));
      settle();
    }
  });
}

function seed(state: Record<string, unknown>) {
  shared.data.set(NAME, JSON.stringify({ version: 7, state }));
}

describe("two windows saving before each other's notice arrives", () => {
  it.each(["distinct", "same", "remove and add"] as const)("merges saved Claude combinations across two stale windows: %s", async (scenario) => {
    const entry = (name: string, model = "") => ({ name, model, effort: "", profile: { collab: {} } });
    seed({ savedClaudeLaunches: scenario === "remove and add" ? [entry("old")] : [] });
    const a = await openWindow(), b = await openWindow(false);
    const first = inWindow(a, () => scenario === "remove and add"
      ? a.store.getState().removeSavedClaudeLaunch("old")
      : a.store.getState().addSavedClaudeLaunch(entry("first", "sonnet")));
    const second = inWindow(b, () => b.store.getState().addSavedClaudeLaunch(entry(scenario === "same" ? "first" : "second", "haiku")));
    await settleActions(a);
    expect(await first).toBe(true);
    expect(await second).toBe(scenario !== "same");
    const disk = shared.saved().state.savedClaudeLaunches;
    if (scenario === "same") expect(disk[0].model).toBe("sonnet");
    const expected = scenario === "distinct" ? ["first", "second"] : scenario === "same" ? ["first"] : ["second"];
    expect(disk.map((item: { name: string }) => item.name).sort()).toEqual(expected);
    expect(a.store.getState().savedClaudeLaunches).toEqual(disk);
    expect(b.store.getState().savedClaudeLaunches).toEqual(disk);
  });

  it("confirms a detached window first and rejects a main-window save with the same name", async () => {
    const entry = (model: string) => ({ name: "unique", model, effort: "", profile: {} });
    seed({ savedClaudeLaunches: [] });
    const main = await openWindow(), child = await openWindow(false);
    const first = inWindow(child, () => child.store.getState().addSavedClaudeLaunch(entry("haiku")));
    await settleActions(main);
    expect(await first).toBe(true);
    expect(await inWindow(main, () => main.store.getState().addSavedClaudeLaunch(entry("sonnet")))).toBe(false);
    inWindow(main, settle);
    expect(shared.saved().state.savedClaudeLaunches.map((row: { model: string }) => row.model)).toEqual(["haiku"]);
  });

  it("routes saved combinations to the surviving owner after the original main window closes", async () => {
    seed({ savedClaudeLaunches: [] });
    const main = await openWindow();
    const owner = await openWindow(false, "mycmux-w1");
    const peer = await openWindow(false, "mycmux-w2");
    const entry = { name: "after close", model: "sonnet", effort: "", profile: {} };
    expect(await inWindow(main, () => main.store.getState().addSavedClaudeLaunch({ ...entry, name: "before" }))).toBe(true);
    await settleActions(main);
    main.channels.forEach(channel => channel.close());
    shared.windows = shared.windows.filter(storage => storage !== main.storage);
    roles.writer = "mycmux-w1";
    let confirmed: boolean | undefined;
    const request = inWindow(peer, () => peer.store.getState().addSavedClaudeLaunch(entry));
    void Promise.resolve(request).then(value => { confirmed = value; }).catch(() => { confirmed = false; });
    await settleActions(owner);
    expect(confirmed).toBe(true);
    expect(await inWindow(owner, () => owner.store.getState().addSavedClaudeLaunch({ ...entry, model: "haiku" }))).toBe(false);
    expect(shared.saved().state.savedClaudeLaunches.find((v: { name: string }) => v.name === entry.name).model).toBe("sonnet");
  });

  const saved = (name: string, model = "sonnet") => ({ name, model, effort: "", profile: { collab: {} } });
  const close = (win: Win) => {
    win.channels.forEach(channel => channel.close());
    shared.windows = shared.windows.filter(storage => storage !== win.storage);
  };
  it("keeps the confirmed name when the owner closes before any notice is delivered", async () => {
    seed({ savedClaudeLaunches: [] });
    const main = await openWindow(), owner = await openWindow(false);
    expect(await inWindow(main, () => main.store.getState().addSavedClaudeLaunch(saved("X")))).toBe(true);
    expect(owner.store.getState().savedClaudeLaunches).toEqual([]);
    close(main); roles.writer = "mycmux-w1";
    expect(await inWindow(owner, () => owner.store.getState().addSavedClaudeLaunch(saved("X", "haiku")))).toBe(false);
    inWindow(owner, settle);
    expect(shared.saved().state.savedClaudeLaunches).toEqual([saved("X")]);
    expect(owner.store.getState().savedClaudeLaunches).toEqual([saved("X")]);
  });

  it("keeps a removal when a stale unrelated settings write arrives after the add and removal", async () => {
    seed({ savedClaudeLaunches: [], notificationsEnabled: true });
    const a = await openWindow(), b = await openWindow(false);
    expect(await inWindow(a, () => a.store.getState().addSavedClaudeLaunch(saved("X")))).toBe(true);
    expect(await inWindow(a, () => a.store.getState().removeSavedClaudeLaunch("X"))).toBe(true);
    inWindow(b, () => b.store.getState().setNotificationsEnabled(false));
    inWindow(a, settle);
    expect(shared.saved().state).toMatchObject({ savedClaudeLaunches: [], notificationsEnabled: false });
    for (const win of [a, b]) expect(win.store.getState().savedClaudeLaunches).toEqual([]);
  });

  it.each(["add", "remove"])("never performs an expired %s after reporting failure", async action => {
    const before = action === "add" ? [] : [saved("X")];
    seed({ savedClaudeLaunches: before });
    const main = await openWindow(), child = await openWindow(false);
    vi.useFakeTimers();
    const ack = inWindow(child, () => action === "add" ? child.store.getState().addSavedClaudeLaunch(saved("X"))
      : child.store.getState().removeSavedClaudeLaunch("X")).then(() => "success", () => "failed");
    await vi.advanceTimersByTimeAsync(10250);
    expect(await ack).toBe("failed");
    inWindow(main, settle);
    await vi.advanceTimersByTimeAsync(0);
    inWindow(main, settle);
    expect(shared.saved().state.savedClaudeLaunches).toEqual(before);
  });

  it("confirms an applied edit after a delayed reply without repeating it", async () => {
    seed({ savedClaudeLaunches: [] });
    const main = await openWindow(), child = await openWindow(false);
    vi.useFakeTimers();
    const ack = inWindow(child, () => child.store.getState().addSavedClaudeLaunch(saved("X"))).then(Boolean, () => false);
    await vi.advanceTimersByTimeAsync(0);
    inWindow(main, settle);
    await vi.advanceTimersByTimeAsync(0);
    expect(shared.saved().state.savedClaudeLaunches).toEqual([saved("X")]);
    // Hold the broadcast receipt beyond the former failure timeout.
    await vi.advanceTimersByTimeAsync(10500);
    expect(await ack).toBe(true);
    inWindow(main, settle);
    expect(shared.saved().state.savedClaudeLaunches).toEqual([saved("X")]);
  });

  it("readdresses an undelivered request when its original writer closes", async () => {
    seed({ savedClaudeLaunches: [] });
    const main = await openWindow(), owner = await openWindow(false), peer = await openWindow(false, "mycmux-w2");
    vi.useFakeTimers();
    const ack = inWindow(peer, () => peer.store.getState().addSavedClaudeLaunch(saved("X"))).then(Boolean, () => false);
    await vi.advanceTimersByTimeAsync(0);
    close(main); roles.writer = "mycmux-w1";
    for (let round = 0; round < 3; round++) {
      await vi.advanceTimersByTimeAsync(300);
      inWindow(owner, settle);
    }
    await vi.advanceTimersByTimeAsync(10500);
    expect(await ack).toBe(true);
    expect(shared.saved().state.savedClaudeLaunches).toEqual([saved("X")]);
  });

  it("keeps the last grouping capacity when a second window saves an unrelated setting", async () => {
    const display = "2048@1";
    seed({ groupingCapacityByDisplay: { [display]: { count: 4, rows: 1 } }, notificationsEnabled: true });
    const a = await openWindow(), b = await openWindow(false);
    inWindow(a, () => {
      a.store.getState().setGroupingCapacity(display, { count: 5, rows: 1 });
      a.store.getState().setGroupingCapacity(display, { count: 6, rows: 2 });
    });
    settle();
    const capacity = { [display]: { count: 6, rows: 2 } };
    expect(b.store.getState().groupingCapacityByDisplay).toEqual(capacity);
    inWindow(b, () => b.store.getState().setNotificationsEnabled(false));
    settle();
    const expected = { groupingCapacityByDisplay: capacity, notificationsEnabled: false };
    expect(shared.saved().state).toMatchObject(expected);
    for (const win of [a, b]) expect(win.store.getState()).toMatchObject(expected);
  });

  it("K1: keeps a toggle confirmed in window A when stale window B saves a different item", async () => {
    seed({ notificationsEnabled: true, toastSystemEnabled: true, launcherHiddenIds: [] });
    const a = await openWindow(), b = await openWindow();
    inWindow(a, () => a.store.getState().setNotificationsEnabled(false));
    // B has seen neither A's storage change nor A's notice yet.
    expect(b.store.getState().notificationsEnabled).toBe(true);
    inWindow(b, () => b.store.getState().setToastSystemEnabled(false));
    settle();
    expect(shared.saved().state).toMatchObject({ notificationsEnabled: false, toastSystemEnabled: false });
    expect(a.store.getState()).toMatchObject({ notificationsEnabled: false, toastSystemEnabled: false });
    expect(b.store.getState()).toMatchObject({ notificationsEnabled: false, toastSystemEnabled: false });
  });

  it("K1: the same holds when the later window is the one that saves first", async () => {
    seed({ notificationsEnabled: true, toastSystemEnabled: true, launcherHiddenIds: [] });
    const a = await openWindow(), b = await openWindow();
    inWindow(b, () => b.store.getState().setToastSystemEnabled(false));
    inWindow(a, () => a.store.getState().setNotificationsEnabled(false));
    settle();
    expect(shared.saved().state).toMatchObject({ notificationsEnabled: false, toastSystemEnabled: false });
    expect(a.store.getState().toastSystemEnabled).toBe(false);
    expect(b.store.getState().notificationsEnabled).toBe(false);
  });

  it("K2: keeps both launcher items hidden when two windows hide different items", async () => {
    seed({ notificationsEnabled: true, launcherHiddenIds: [] });
    const a = await openWindow(), b = await openWindow();
    inWindow(a, () => a.store.getState().setLauncherItemHidden("claude", true));
    inWindow(b, () => b.store.getState().setLauncherItemHidden("codex", true));
    settle();
    expect([...shared.saved().state.launcherHiddenIds].sort()).toEqual(["claude", "codex"]);
    expect([...a.store.getState().launcherHiddenIds].sort()).toEqual(["claude", "codex"]);
    expect([...b.store.getState().launcherHiddenIds].sort()).toEqual(["claude", "codex"]);
  });

  it("K2: keeps an item unhidden by A when stale B hides another one", async () => {
    seed({ launcherHiddenIds: ["codex"] });
    const a = await openWindow(), b = await openWindow();
    inWindow(a, () => a.store.getState().setLauncherItemHidden("codex", false));
    inWindow(b, () => b.store.getState().setLauncherItemHidden("web-grok", true));
    settle();
    expect(shared.saved().state.launcherHiddenIds).toEqual(["web-grok"]);
    expect(a.store.getState().launcherHiddenIds).toEqual(["web-grok"]);
    expect(b.store.getState().launcherHiddenIds).toEqual(["web-grok"]);
  });

  it("does not keep repairing once both windows agree (no write loop)", async () => {
    seed({ notificationsEnabled: true, toastSystemEnabled: true, launcherHiddenIds: [] });
    const a = await openWindow(), b = await openWindow();
    inWindow(a, () => a.store.getState().setNotificationsEnabled(false));
    inWindow(b, () => b.store.getState().setToastSystemEnabled(false));
    settle();
    const before = shared.data.get(NAME);
    inWindow(a, () => a.store.getState().setNotificationsEnabled(false));
    settle();
    expect(shared.data.get(NAME)).toBe(before);
    expect(bus.queue.length).toBe(0);
  });

  it("a later deliberate change to the same item by a window that saw the first one still wins", async () => {
    seed({ notificationsEnabled: true });
    const a = await openWindow(), b = await openWindow();
    inWindow(a, () => a.store.getState().setNotificationsEnabled(false));
    settle();
    inWindow(b, () => b.store.getState().setNotificationsEnabled(true));
    settle();
    expect(shared.saved().state.notificationsEnabled).toBe(true);
    expect(a.store.getState().notificationsEnabled).toBe(true);
  });
});

describe("notices between windows", () => {
  it("each window's first store has the same local counter, yet its notice still reaches the other window", async () => {
    seed({ notificationsEnabled: true });
    const a = await openWindow(), b = await openWindow();
    inWindow(a, () => a.store.getState().setNotificationsEnabled(false));
    while (bus.queue.length) {
      const { to, data } = bus.queue.shift()!;
      to.onmessage?.({ data } as MessageEvent);
    }
    const ledger = (b.coordinator as { ledgers: Map<string, { latestRaw: string | null }> }).ledgers.get(NAME)!;
    expect(ledger.latestRaw).toBe(shared.data.get(NAME));
  });
});

describe("a window that only receives settings", () => {
  it("K13: keeps a bounded, small record of past saves however many updates arrive", async () => {
    seed({ dshAcpExecutablePath: "" });
    const writer = await openWindow(), receiver = await openWindow();
    const path = (n: number) => `C:/tools/${"x".repeat(1500)}/run-${n}.exe`;
    for (let n = 0; n < 200; n++) {
      inWindow(writer, () => writer.store.getState().setDshAcpExecutablePath(path(n)));
      settle();
    }
    expect(receiver.store.getState().dshAcpExecutablePath).toBe(path(199));
    const coordinator = receiver.coordinator as { ledgers: Map<string, { knownRaws: Set<string> }> };
    const known = [...coordinator.ledgers.get(NAME)!.knownRaws];
    // Not a growing history of whole settings texts.
    expect(known.length).toBeLessThanOrEqual(64);
    expect(known.reduce((sum, entry) => sum + entry.length, 0)).toBeLessThan(4096);
  });

  it("K13: still recognises the lagging disk copy of the previous save after trimming", async () => {
    seed({ notificationsEnabled: true, toastSystemEnabled: true });
    const seedText = shared.data.get(NAME)!;
    const a = await openWindow(), b = await openWindow();
    inWindow(a, () => a.store.getState().setNotificationsEnabled(false));
    settle();
    // B's disk cache is made stale again (as if WebKit had not committed).
    b.storage.cache.set(NAME, seedText);
    inWindow(b, () => b.store.getState().setToastSystemEnabled(false));
    settle();
    expect(shared.saved().state).toMatchObject({ notificationsEnabled: false, toastSystemEnabled: false });
  });
});

const BROKEN = '{"version":7,"state":{"dshAcpHomePath":"synthetic-only';
const ACCOUNT_NAME = "mycmux-account-auto-switch";
const backupKeys = (name: string) => [...shared.data.keys()].filter((key) => key.startsWith(name + ".unreadable."));

async function dismissWarning(fragment: string) {
  const { useToastStore } = await import("../../src/stores/toastStore");
  await vi.waitFor(() => expect(useToastStore.getState().toasts).toEqual([
    expect.objectContaining({ kind: "warning", message: expect.stringContaining(fragment) }),
  ]));
  const { toasts, dismissToast } = useToastStore.getState();
  expect(toasts[0].message).not.toContain(BROKEN);
  dismissToast(toasts[0].id);
  return useToastStore;
}

describe("unreadable saved settings", () => {
  it("keeps the original until an edit, then saves from defaults and warns once per window", async () => {
    shared.data.set(NAME, BROKEN);
    const win = await openWindow();
    expect(win.store.getState().crsmShowCodex).toBe(true);
    expect(shared.data.get(NAME)).toBe(BROKEN);
    expect(backupKeys(NAME)).toEqual([expect.stringMatching(/^mycmux-settings\.unreadable\.\d+:[a-z0-9]+$/)]);
    const [backup] = backupKeys(NAME);
    expect(shared.data.get(backup)).toBe(BROKEN);
    const toast = await dismissWarning("控えを残し");

    await win.store.persist.rehydrate();
    win.store.getState().setCrsmShowCodex(false);
    expect(shared.saved()).toMatchObject({ version: 7, state: { crsmShowCodex: false } });
    expect(shared.data.get(backup)).toBe(BROKEN);
    // Another unreadable store in the same window must not reopen the dismissed notice.
    shared.data.set(ACCOUNT_NAME, BROKEN);
    win.storage.refresh();
    const { useAccountAutoSwitchStore } = await import("../../src/stores/accountAutoSwitchStore");
    await useAccountAutoSwitchStore.persist.rehydrate();
    expect(backupKeys(ACCOUNT_NAME)).toHaveLength(1);
    expect(toast.getState().toasts).toEqual([]);
  });

  it.each(["ordinary", "field"])("recovers when the first read of the broken value is a %s write", async (path) => {
    const win = await openWindow();
    shared.data.set(NAME, BROKEN);
    win.storage.refresh();
    if (path === "ordinary") {
      win.store.getState().setCrsmShowCodex(false);
      expect(shared.saved().state.crsmShowCodex).toBe(false);
    } else {
      win.store.getState().setLauncherItemHidden("codex", true);
      expect(shared.saved().state.launcherHiddenIds).toEqual(["codex"]);
    }
    expect(backupKeys(NAME)).toHaveLength(1);
    expect(shared.data.get(backupKeys(NAME)[0])).toBe(BROKEN);
    await dismissWarning("控えを残し");
  });

  it("warns when only account auto-switch settings are unreadable and saves the next choice", async () => {
    shared.data.set(ACCOUNT_NAME, BROKEN);
    await openWindow();
    const { useAccountAutoSwitchStore: accounts } = await import("../../src/stores/accountAutoSwitchStore");
    expect(accounts.getState().enabled.codex).toBe(false);
    await dismissWarning("控えを残し");
    expect(backupKeys(ACCOUNT_NAME)).toHaveLength(1);
    accounts.getState().setEnabled("codex", true);
    expect(JSON.parse(shared.data.get(ACCOUNT_NAME)!)).toMatchObject({ state: { enabled: { codex: true } } });
    expect(shared.data.get(backupKeys(ACCOUNT_NAME)[0])).toBe(BROKEN);
  });

  it("keeps one verified backup and both stale windows' edits without broadcasting the broken text", async () => {
    shared.data.set(NAME, BROKEN);
    const write = vi.spyOn(WindowStorage.prototype, "setItem");
    const a = await openWindow();
    await dismissWarning("控えを残し");
    const b = await openWindow();
    await dismissWarning("控えを残し");
    expect(backupKeys(NAME)).toHaveLength(1);
    const [backup] = backupKeys(NAME);
    expect(write.mock.calls.filter(([key]) => key === backup)).toEqual([[backup, BROKEN]]);

    inWindow(a, () => a.store.getState().setNotificationsEnabled(false));
    inWindow(b, () => b.store.getState().setLauncherItemHidden("codex", true));
    for (const { data } of bus.queue) expect(data).not.toHaveProperty("prevRaw", BROKEN);
    settle();
    const edits = { notificationsEnabled: false, launcherHiddenIds: ["codex"] };
    expect(shared.saved().state).toMatchObject(edits);
    expect(a.store.getState()).toMatchObject(edits);
    expect(b.store.getState()).toMatchObject(edits);
    expect(shared.data.get(backup)).toBe(BROKEN);
    expect(write.mock.calls.filter(([key]) => key === backup)).toHaveLength(1);
  });

  it.each(["quota", "read-back mismatch"])("blocks ordinary and field writes on backup failure (%s)", async (failure) => {
    shared.data.set(NAME, BROKEN);
    const original = WindowStorage.prototype.setItem;
    const write = vi.spyOn(WindowStorage.prototype, "setItem").mockImplementation(function (this: WindowStorage, key, value) {
      if (key.startsWith(NAME + ".unreadable.")) {
        if (failure === "quota") throw new DOMException("full", "QuotaExceededError");
        value = "different contents";
      }
      original.call(this, key, value);
    });
    const win = await openWindow();
    const toast = await dismissWarning("控えも残せませんでした");
    win.store.getState().setNotificationsEnabled(false);
    win.store.getState().setLauncherItemHidden("codex", true);
    expect(shared.data.get(NAME)).toBe(BROKEN);
    expect(write.mock.calls.filter(([key]) => key === NAME)).toEqual([]);
    if (failure === "read-back mismatch") {
      // Even a nonmatching backup that already exists must be left intact.
      expect(write.mock.calls).toHaveLength(1);
      expect(shared.data.get(backupKeys(NAME)[0])).toBe("different contents");
    }
    expect(toast.getState().toasts).toEqual([]);
  });

  it.each(["add", "remove"])("confirms a peer's %s only after the unreadable original has a verified backup", async (action) => {
    seed({ savedClaudeLaunches: [] });
    const main = await openWindow(), peer = await openWindow(false);
    const entry = { name: "shared", model: "sonnet", effort: "", profile: { collab: {} } };
    if (action === "remove") {
      expect(await inWindow(main, () => main.store.getState().addSavedClaudeLaunch(entry))).toBe(true);
      await settleActions(main);
    }
    shared.data.set(NAME, BROKEN);
    main.storage.refresh();
    peer.storage.refresh();
    const write = vi.spyOn(main.storage, "setItem").mockImplementation((key, value) => {
      if (key.startsWith(NAME + ".unreadable.")) throw new DOMException("full", "QuotaExceededError");
      WindowStorage.prototype.setItem.call(main.storage, key, value);
    });
    const request = () => inWindow(peer, () => action === "add"
      ? peer.store.getState().addSavedClaudeLaunch(entry)
      : peer.store.getState().removeSavedClaudeLaunch(entry.name));
    const failed = expect(request()).rejects.toThrow("Settings writer could not save");
    await settleActions(main);
    await failed;
    expect(shared.data.get(NAME)).toBe(BROKEN);
    expect(backupKeys(NAME)).toHaveLength(0);
    write.mockRestore();

    const retried = request();
    await settleActions(main);
    expect(await retried).toBe(true);
    expect(backupKeys(NAME)).toHaveLength(1);
    expect(shared.data.get(backupKeys(NAME)[0])).toBe(BROKEN);
    const expected = action === "add" ? [entry] : [];
    expect(shared.saved().state.savedClaudeLaunches).toEqual(expected);
    for (const win of [main, peer]) expect(win.store.getState().savedClaudeLaunches).toEqual(expected);
  });

  it("leaves an unreadable original intact when a delayed peer notice would repair a stale save", async () => {
    seed({ notificationsEnabled: true, toastSystemEnabled: true });
    const a = await openWindow(), b = await openWindow();
    inWindow(a, () => a.store.getState().setNotificationsEnabled(false));
    const pendingFromA = bus.queue.length;
    inWindow(b, () => b.store.getState().setToastSystemEnabled(false));
    shared.data.set(NAME, BROKEN);
    a.storage.refresh();
    const write = vi.spyOn(a.storage, "setItem");
    const original = WindowStorage.prototype.setItem;
    write.mockImplementation((key, value) => {
      if (key.startsWith(NAME + ".unreadable.")) throw new DOMException("full", "QuotaExceededError");
      original.call(a.storage, key, value);
    });
    // Only B's notice reaches A. A sees the broken disk copy as it tries to repair.
    for (const { to, data } of bus.queue.slice(pendingFromA)) to.onmessage?.({ data } as MessageEvent);
    expect(write.mock.calls).toEqual([[expect.stringContaining(NAME + ".unreadable."), BROKEN]]);
    expect(shared.data.get(NAME)).toBe(BROKEN);
  });

  it("hydrates and saves readable settings without making a backup or warning", async () => {
    seed({ notificationsEnabled: false });
    const win = await openWindow();
    expect(win.store.getState().notificationsEnabled).toBe(false);
    win.store.getState().setNotificationsEnabled(true);
    expect(shared.saved().state.notificationsEnabled).toBe(true);
    expect([...shared.data.keys()]).toEqual([NAME]);
    const { useToastStore } = await import("../../src/stores/toastStore");
    expect(useToastStore.getState().toasts).toEqual([]);
  });
});
