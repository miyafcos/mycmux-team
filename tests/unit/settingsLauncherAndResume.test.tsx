// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  dirs: {
    view: null as import("../../src/lib/ipc").LauncherDirsView | null,
    load: vi.fn(async () => {}),
    loading: false,
    scanning: false,
    error: null,
  },
}));

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: mocks.invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn(async () => "/projects") }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../../src/stores/launcherDirsStore", () => ({
  useLauncherDirsStore: (select?: (state: typeof mocks.dirs) => unknown) =>
    select ? select(mocks.dirs) : mocks.dirs,
}));

import { AGENT_CATALOG, LAUNCHABLE_AGENTS } from "../../src/lib/agentCatalog";
import { isAgentServiceVisible } from "../../src/lib/agentServiceVisibility";
import { migratePersistedSettings, SETTINGS_STORE_VERSION } from "../../src/stores/settingsMigration";
import { useAgentServiceDetectionStore } from "../../src/stores/agentServiceDetectionStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { applyExternalStoreUpdate } from "../../src/stores/syncedPersist";
import { useWorkspaceLayoutStore } from "../../src/stores/workspaceLayoutStore";
import CrsmPalette from "../../src/components/CommandPalette/CrsmPalette";
import AgentSelector from "../../src/components/setup/AgentSelector";
import { LauncherTab } from "../../src/components/settings/tabs/LauncherTab";
import { dirSections } from "../../src/components/workspace/launcherModel";
import LauncherPane from "../../src/components/workspace/LauncherPane";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};

const claudeSession = {
  kind: "claude" as const,
  id: "synthetic-claude-session-1",
  label: "北斗学院カリキュラム整理",
  cwd: "/projects/hokuto-gakuin",
  preview: "北斗学院の進捗を確認",
  last_activity: "2026-11-20T09:00:00Z",
  source: "claude-live",
  source_path: "",
  files_modified: [],
  incomplete_tasks: [],
  has_user_messages: true,
};

const codexSession = {
  kind: "codex" as const,
  id: "synthetic-codex-session-2",
  label: "サンプル企画テスト整備",
  cwd: "/projects/sample-kikaku",
  preview: "サンプル企画の単体試験を実行",
  last_activity: "2026-11-20T10:00:00Z",
  source: "codex-live",
  source_path: "",
  files_modified: [],
  incomplete_tasks: [],
  has_user_messages: true,
};

const installed = Object.fromEntries(LAUNCHABLE_AGENTS.map(({ target }) => [target, true]));

function syntheticDirsView(): import("../../src/lib/ipc").LauncherDirsView {
  return {
    json_path: "/projects/.mycmux/launcher-dirs.json",
    roots_txt_path: "/projects/.mycmux/launch-roots.txt",
    home_path: "/projects",
    test_profile_active: true,
    entries_exist: [["e-codex", true], ["e-dev", true]],
    doc: {
      version: 1,
      sections: [
        { id: "codex", label: "北斗学院Codex分類" },
        { id: "dev", label: "開発" },
      ],
      entries: [
        { id: "e-codex", section: "codex", path: "/projects/hokuto-codex", label: "北斗Codex", source: "manual", added_at: "2026-11-01T00:00:00Z" },
        { id: "e-dev", section: "dev", path: "/projects/sample-dev", label: "サンプル開発", source: "manual", added_at: "2026-11-01T00:00:00Z" },
      ],
      ignored_paths: [],
      rules: [],
      last_scan: null,
      export: { roots_txt_written_at: null, last_external_merge_at: null },
    },
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  mocks.dirs.view = null;
  useSettingsStore.setState({
    agentServiceVisibility: {},
    launcherHiddenIds: [],
    crsmShowClaude: true,
    crsmShowCodex: true,
    crsmShowClaudeCodex: true,
    hideSessionsWithoutUserMessages: true,
  });
  useAgentServiceDetectionStore.setState({ detection: { status: "success", installed } });
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "detect_agent_services") return { status: "success", installed };
    if (command === "crsm_list_sessions") {
      return {
        sessions: [claudeSession, codexSession],
        cacheAgeMs: 0,
        cacheGeneratedAtMs: Date.now(),
        cacheTtlMs: 60000,
        refreshing: false,
      };
    }
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function render(node: ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

describe("U-17 / S1R-001・004・005・009・011・015: ランチャーと再開の保存互換・適用範囲分離・再開ガード", () => {
  it("S1R-009: 表示中の再開行は操作で1回起動し、選択直後に非表示へ変わった再開行は起動直前ガードで止める", async () => {
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    useSettingsStore.setState({
      agentServiceVisibility: { claude: true, codex: true },
      launcherHiddenIds: [],
      crsmShowClaude: true,
      crsmShowCodex: true,
    });

    await render(
      <LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="session-1" isActive={true} />,
    );
    await vi.waitFor(() => expect(host.textContent).toContain("サンプル企画の単体試験を実行"));

    // 対照: 表示中の Codex 再開行をクリックすると正しいセッションが1回起動する
    const codexRow = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("サンプル企画の単体試験を実行"),
    );
    expect(codexRow).toBeDefined();
    await act(async () => {
      codexRow!.click();
    });
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(addSpy).toHaveBeenCalledWith(
      "ws-1",
      "pane-1",
      expect.objectContaining({
        agentKind: "codex",
        agentSessionId: "synthetic-codex-session-2",
        launchEnv: { MYCMUX_RESUME: "codex", MYCMUX_SESSION_ID: "synthetic-codex-session-2" },
      }),
    );

    // 起動直前ガード: 描画済み行のクリックと同一ターンでサービスが非表示化された場合も起動しない
    addSpy.mockClear();
    const claudeRow = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes("北斗学院の進捗を確認"),
    );
    expect(claudeRow).toBeDefined();
    await act(async () => {
      useSettingsStore.getState().setAgentServiceVisible("claude", false);
      claudeRow!.click();
    });
    expect(addSpy).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("北斗学院の進捗を確認");
    expect(host.textContent).toContain("サンプル企画の単体試験を実行");
  });

  it("S1R-001: 保存版7のまま旧版→新版→旧版で両方の値と全表示面（ランチャー・履歴パレット・新規ワークスペース）が変わらない", async () => {
    expect(SETTINGS_STORE_VERSION).toBe(7);
    const v7Wire = {
      version: 7,
      state: {
        agentServiceVisibility: { claude: true, codex: true },
        launcherHiddenIds: ["codex", "web-grok"],
        crsmShowClaude: true,
        crsmShowCodex: true,
        crsmShowClaudeCodex: true,
      },
    };
    localStorage.setItem("mycmux-settings", JSON.stringify(v7Wire));
    await useSettingsStore.persist.rehydrate();

    // 1. 新版で読んでもどちらの値も書き換えない
    expect(useSettingsStore.getState().agentServiceVisibility).toEqual({ claude: true, codex: true });
    expect(useSettingsStore.getState().launcherHiddenIds).toEqual(["codex", "web-grok"]);

    // 2. LauncherPane: 新規起動の Codex と web-grok だけ隠れ、続きからの Codex と他の Web は出る
    await render(
      <LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="session-1" isActive={false} />,
    );
    await vi.waitFor(() => expect(host.textContent).toContain("サンプル企画の単体試験を実行"));
    expect(host.querySelector('button[title="Codex"]')).toBeNull();
    expect(host.querySelector('button[title="Claude Code"]')).not.toBeNull();
    for (const webItem of AGENT_CATALOG.filter((item) => item.kind === "web")) {
      expect(Boolean(host.querySelector(`button[title="${webItem.label}"]`))).toBe(webItem.target !== "web-grok");
    }

    // 3. CrsmPalette: 全体の Codex はオンなので種類絞り込みにも引き継ぎ先にも出る
    await render(<CrsmPalette open onClose={vi.fn()} />);
    await vi.waitFor(() => expect(host.querySelectorAll(".cmux-crsm-item").length).toBeGreaterThan(0));
    expect([...host.querySelectorAll(".cmux-crsm-filter-button")].some((b) => b.textContent === "Codex")).toBe(true);
    expect([...host.querySelectorAll(".cmux-crsm-target-button")].some((b) => b.textContent?.includes("Codex"))).toBe(true);

    // 4. 新しいワークスペース (AgentSelector): Codex が候補に残る
    await render(<AgentSelector slotIndex={0} value={{ target: "claude" }} onChange={vi.fn()} />);
    expect(host.querySelector('option[value="codex"]')).not.toBeNull();

    // 5. 旧版へ戻して全体 Codex をオフ→オンしても launcherHiddenIds の codex 非表示が失われない
    useSettingsStore.getState().setAgentServiceVisible("codex", false);
    useSettingsStore.getState().setAgentServiceVisible("codex", true);
    const savedAfterRoundTrip = JSON.parse(localStorage.getItem("mycmux-settings")!);
    expect(savedAfterRoundTrip.version).toBe(7);
    expect(savedAfterRoundTrip.state.agentServiceVisibility.codex).toBe(true);
    expect(savedAfterRoundTrip.state.launcherHiddenIds).toEqual(["codex", "web-grok"]);
  });

  it("S1R-004: 分類 ID が CLI 名と同じ codex のフォルダ分類を非表示にしていても再表示せず全体設定も変えない", async () => {
    const view = syntheticDirsView();
    const persisted = migratePersistedSettings(
      {
        launcherHiddenIds: ["codex"],
        agentServiceVisibility: { codex: true },
      },
      7,
      "Windows NT 10.0",
      "Win32",
    ) as { launcherHiddenIds: string[]; agentServiceVisibility: Record<string, boolean> };

    expect(persisted.launcherHiddenIds).toEqual(["codex"]);
    expect(isAgentServiceVisible("codex", persisted.agentServiceVisibility, { status: "success", installed })).toBe(true);
    expect(dirSections(view, persisted.launcherHiddenIds).map((section) => section.id)).toEqual(["dev"]);
  });

  it("S1R-005: 別窓が直前に書いた Web 非表示 ID を保ったまま、新規起動欄の明示操作を最新保存値へ適用する", async () => {
    useSettingsStore.setState({
      agentServiceVisibility: { codex: true },
      launcherHiddenIds: ["codex"],
    });
    await render(<LauncherTab />);

    // storage イベント到着前に別窓が web-grok も非表示にして保存した状態を再現
    const latestOnDisk = JSON.parse(localStorage.getItem("mycmux-settings")!);
    latestOnDisk.state.launcherHiddenIds = ["codex", "web-grok"];
    localStorage.setItem("mycmux-settings", JSON.stringify(latestOnDisk));

    const launchGroup = [...host.querySelectorAll("fieldset")].find((fs) =>
      fs.querySelector("legend")?.textContent?.includes("新規に起動"),
    )!;
    expect(launchGroup).toBeDefined();
    const launchCodexInput = [...launchGroup.querySelectorAll("label")]
      .find((label) => label.textContent?.includes("Codex") && !label.textContent?.includes("claude-codex"))!
      .querySelector<HTMLInputElement>("input")!;
    expect(launchCodexInput.checked).toBe(false);

    await act(async () => {
      launchCodexInput.click();
    });

    const saved = JSON.parse(localStorage.getItem("mycmux-settings")!);
    expect(saved.version).toBe(7);
    expect(saved.state.launcherHiddenIds).toEqual(["web-grok"]);
    expect(useSettingsStore.getState().launcherHiddenIds).toEqual(["web-grok"]);
  });

  it("S1R-011・015: 統合画面の各チェック群が fieldset/legend で区別され、空フォルダの案内も「ランチャーと再開」を指す", async () => {
    const onOpenCrsmPalette = vi.fn();
    const onClose = vi.fn();
    await render(<LauncherTab onOpenCrsmPalette={onOpenCrsmPalette} onClose={onClose} />);

    const legends = [...host.querySelectorAll("fieldset > legend")].map((el) => el.textContent?.trim());
    expect(legends).toEqual([
      "使うサービス（すべての場所）",
      "新規に起動（起動メニューのみ）",
      "Web（起動メニューのみ）",
      "再開する種類の絞り込み",
    ]);

    const text = host.textContent ?? "";
    expect(text).toContain("すべての場所");
    expect(text).toContain("起動メニュー");
    expect(text).toContain("claude-codex");
    expect(text).not.toContain("Hybrid (Claude+Codex)");
    expect(text).not.toContain("Resume（セッション再開）");

    // 履歴から再開の絞り込みは 4 件のみ (Grok は足さない)
    const resumeFieldset = [...host.querySelectorAll("fieldset")].find(
      (fs) => fs.querySelector("legend")?.textContent?.trim() === "再開する種類の絞り込み",
    )!;
    expect([...resumeFieldset.querySelectorAll("label")].map((l) => l.textContent?.trim())).toEqual([
      "Claude Code",
      "Codex",
      "claude-codex",
      "ユーザー発言のないセッションを隠す",
    ]);

    const openResumeButton = [...host.querySelectorAll("button")].find(
      (btn) => btn.textContent?.startsWith("セッションを再開"),
    );
    expect(openResumeButton).toBeDefined();
    await act(async () => {
      openResumeButton!.click();
    });
    expect(onOpenCrsmPalette).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();

    // 空フォルダから設定を開くボタンのツールチップも「設定 → ランチャーと再開 を開く」になっていること
    mocks.dirs.view = {
      ...syntheticDirsView(),
      doc: {
        ...syntheticDirsView().doc,
        sections: [{ id: "dev", label: "開発" }],
        entries: [],
      },
    };
    await render(
      <LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="session-1" isActive={false} />,
    );
    const emptyDirAction = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.includes("設定で登録"),
    );
    expect(emptyDirAction).toBeDefined();
    expect(emptyDirAction!.title).toBe("設定 → ランチャーと再開 を開く");
  });

  it("S1FR-002 / S1F2R-001: 新規起動欄の切り替えは唯一の保存値読み取り直後に別窓の書き込みが確定しても両方の選択を残す", async () => {
    useSettingsStore.setState({
      agentServiceVisibility: Object.fromEntries(LAUNCHABLE_AGENTS.map((a) => [a.target, true])),
      launcherHiddenIds: ["codex"],
    });
    vi.resetModules();
    const { useSettingsStore: peerWindowStore } = await import("../../src/stores/settingsStore");
    await peerWindowStore.persist.rehydrate();
    expect(peerWindowStore.getState().launcherHiddenIds).toEqual(["codex"]);

    await render(<LauncherTab />);

    const launchGroup = [...host.querySelectorAll("fieldset")].find((fs) =>
      fs.querySelector("legend")?.textContent?.includes("新規に起動"),
    )!;
    const launchCodexInput = [...launchGroup.querySelectorAll("label")]
      .find((label) => label.textContent?.includes("Codex") && !label.textContent?.includes("claude-codex"))!
      .querySelector<HTMLInputElement>("input")!;
    expect(launchCodexInput.checked).toBe(false);

    const originalGetItem = Storage.prototype.getItem;
    let reads = 0;
    let injected = 0;
    let inPeerWrite = false;
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
      const value = originalGetItem.call(this, key);
      if (key === "mycmux-settings" && this === localStorage && !inPeerWrite) {
        reads += 1;
        if (injected === 0) {
          injected += 1;
          inPeerWrite = true;
          try {
            peerWindowStore.getState().setLauncherHiddenIds(["codex", "web-grok"]);
          } finally {
            inPeerWrite = false;
          }
          expect(JSON.parse(originalGetItem.call(this, key)!).state.launcherHiddenIds).toEqual(["codex", "web-grok"]);
        }
      }
      return value;
    });

    try {
      const beforeClick = JSON.parse(originalGetItem.call(localStorage, "mycmux-settings")!);
      expect(beforeClick.state.launcherHiddenIds).toEqual(["codex"]);
      await act(async () => {
        launchCodexInput.click();
      });
    } finally {
      getItemSpy.mockRestore();
    }

    const saved = JSON.parse(localStorage.getItem("mycmux-settings")!);
    expect(reads).toBe(1);
    expect(injected).toBe(1);
    expect(saved.state.launcherHiddenIds).toEqual(["web-grok"]);
    expect(useSettingsStore.getState().launcherHiddenIds).toEqual(["web-grok"]);
  });

  it("S1FR-003: 疎なv7保存値で「ランチャーと再開」を閲覧しただけでは未指定サービスを保存領域へ固定しない", async () => {
    const installedExceptHermes = Object.fromEntries(
      LAUNCHABLE_AGENTS.map(({ target }) => [target, target !== "hermes"]),
    );
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "detect_agent_services") {
        return { status: "success", installed: installedExceptHermes };
      }
      return null;
    });
    useAgentServiceDetectionStore.setState({ detection: { status: "idle" } });
    localStorage.setItem(
      "mycmux-settings",
      JSON.stringify({
        version: 7,
        state: {
          agentServiceVisibility: { codex: false },
          launcherHiddenIds: ["codex", "web-grok"],
        },
      }),
    );
    await useSettingsStore.persist.rehydrate();

    await render(<LauncherTab />);
    await vi.waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("detect_agent_services"));
    await vi.waitFor(() => expect(host.textContent).toContain("この PC では見つかりません"));

    const afterViewOnly = JSON.parse(localStorage.getItem("mycmux-settings")!);
    expect(afterViewOnly.version).toBe(7);
    expect(afterViewOnly.state.agentServiceVisibility).toEqual({ codex: false });
    expect(afterViewOnly.state.launcherHiddenIds).toEqual(["codex", "web-grok"]);
  });

  it("S1FR-004: 分類IDとCLI IDが同じ codex の既存データでは、別々に変更できる2つのチェックを出さず単一の共通操作にする", async () => {
    mocks.dirs.view = syntheticDirsView();
    useSettingsStore.setState({
      agentServiceVisibility: { codex: true },
      launcherHiddenIds: ["codex", "web-grok"],
    });
    await render(<LauncherTab />);

    const launchGroup = [...host.querySelectorAll("fieldset")].find((fs) =>
      fs.querySelector("legend")?.textContent?.includes("新規に起動"),
    )!;
    const launchCodexLabel = [...launchGroup.querySelectorAll("label")].find(
      (label) => label.textContent?.includes("Codex") && !label.textContent?.includes("claude-codex"),
    )!;
    expect(launchCodexLabel.textContent).toContain("フォルダ分類「北斗学院Codex分類」も一緒に表示・非表示になります");
    expect(launchCodexLabel.textContent).not.toContain("同じ ID");

    const codexFolderCard = [...host.querySelectorAll("div")].find(
      (div) =>
        div.textContent?.includes("北斗学院Codex分類")
        && div.textContent?.includes("北斗Codex")
        && !div.querySelector("fieldset"),
    )!;
    expect(codexFolderCard).toBeDefined();
    expect(codexFolderCard.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    expect(codexFolderCard.textContent).toContain("共通");

    // 非衝突の分類 ("dev") は従来どおり個別の「表示」チェックを持つ
    const devFolderCard = [...host.querySelectorAll("div")].find(
      (div) =>
        div.textContent?.includes("サンプル開発")
        && !div.textContent?.includes("北斗Codex")
        && !div.querySelector("fieldset"),
    )!;
    expect(devFolderCard.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);

    // S1F2R-013: Codex全体がオフで上の起動行が非表示のときは、分類カード側に単独の「表示」チェックが出て分類だけ表示できる
    await act(async () => {
      useSettingsStore.getState().setAgentServiceVisible("codex", false);
    });
    const lowerSharedLabel = [...host.querySelectorAll("label")].find((label) =>
      label.textContent?.includes("起動メニューの「Codex」と表示設定が共通です"),
    )!;
    expect(lowerSharedLabel).toBeDefined();
    const lowerCheckbox = lowerSharedLabel.querySelector<HTMLInputElement>("input")!;
    expect(lowerCheckbox.checked).toBe(false);
    await act(async () => {
      lowerCheckbox.click();
    });
    expect(useSettingsStore.getState().launcherHiddenIds).toEqual(["web-grok"]);
    expect(useSettingsStore.getState().agentServiceVisibility.codex).toBe(false);
  });

  it("S1FR-005・012: 別窓が保存した全体オフは storage 通知到着前の再開クリックでも抑止し、全サービス・Webの実表示名がカタログと一致する", async () => {
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    useSettingsStore.setState({
      agentServiceVisibility: { claude: true, codex: true },
      launcherHiddenIds: [],
      crsmShowClaude: true,
      crsmShowCodex: true,
    });

    await render(
      <LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="session-1" isActive={false} />,
    );
    await vi.waitFor(() => expect(host.textContent).toContain(claudeSession.preview));

    const claudeResumeBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes(claudeSession.preview),
    )!;

    // 別窓が claude: false を保存したが storage イベントはまだ届いていない状態を再現
    const persisted = JSON.parse(localStorage.getItem("mycmux-settings")!);
    persisted.state.agentServiceVisibility = { claude: false, codex: true };
    localStorage.setItem("mycmux-settings", JSON.stringify(persisted));

    await act(async () => {
      claudeResumeBtn.click();
    });
    expect(addSpy).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain(claudeSession.preview);

    // S1FR-012: 統合画面の実ラベルがカタログ定義と完全一致する
    await render(<LauncherTab />);
    const fieldsets = [...host.querySelectorAll("fieldset")];
    const globalLabels = [...fieldsets[0].querySelectorAll("label > span > span > span:first-child")].map(
      (el) => el.textContent?.trim(),
    );
    expect(globalLabels).toEqual([
      "Claude Code",
      "Codex",
      "claude-codex",
      "Grok Build",
      "Antigravity (agy)",
      "Hermes",
      "Oh My Pi",
      "Cursor",
    ]);
    const webLabels = [...fieldsets[2].querySelectorAll("label")].map((el) => el.textContent?.trim());
    expect(webLabels).toEqual([
      "ChatGPT",
      "Gemini",
      "Grok",
      "Claude.ai",
      "NotebookLM",
      "Browser",
      "ChatGPT dots",
    ]);
  });

  it("S1F2R-005: 検出をやり直して待機中・失敗になっても、直前に不在と確認したサービスはオンに戻らず保存バイトも変えない", async () => {
    const installedWithoutHermes = { ...installed, hermes: false };
    let rejectSecondProbe!: (cause: Error) => void;
    let tries = 0;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command !== "detect_agent_services") return null;
      tries += 1;
      if (tries === 1) return { status: "success", installed: installedWithoutHermes };
      return new Promise((_, reject) => {
        rejectSecondProbe = reject;
      });
    });

    useAgentServiceDetectionStore.setState({ detection: { status: "idle" } });
    useSettingsStore.setState({ agentServiceVisibility: { codex: false }, launcherHiddenIds: [] });

    const hermesGlobalInput = () =>
      [...host.querySelectorAll("fieldset")[0].querySelectorAll("label")]
        .find((label) => label.textContent?.includes("Hermes"))!
        .querySelector<HTMLInputElement>("input")!;
    const hermesStatusText = () =>
      [...host.querySelectorAll("fieldset")[0].querySelectorAll("label")]
        .find((label) => label.textContent?.includes("Hermes"))!
        .querySelector('[role="status"]')!.textContent;
    const showsHermesInNewLaunch = () =>
      [...host.querySelectorAll("fieldset")[1].querySelectorAll("label")].some((label) =>
        label.textContent?.includes("Hermes"),
      );

    await render(<LauncherTab />);
    await vi.waitFor(() => expect(hermesGlobalInput().checked).toBe(false));
    expect(showsHermesInNewLaunch()).toBe(false);
    const persistedBeforeReopen = localStorage.getItem("mycmux-settings");

    await render(<div />);
    await render(<LauncherTab />);
    expect(tries).toBe(2);
    expect(hermesStatusText()).toContain("確認中…");
    expect(hermesGlobalInput().checked).toBe(false);
    expect(showsHermesInNewLaunch()).toBe(false);

    await act(async () => {
      rejectSecondProbe(new Error("synthetic detection unavailable"));
    });
    expect(hermesStatusText()).toContain("確認できませんでした");
    expect(hermesGlobalInput().checked).toBe(false);
    expect(showsHermesInNewLaunch()).toBe(false);
    expect(localStorage.getItem("mycmux-settings")).toBe(persistedBeforeReopen);
  });

  it("S1F2R-006: 別窓が全体オフを確定した直後は、操作窓の localStorage 読み取りキャッシュが遅延していても履歴を再開しない", async () => {
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    useSettingsStore.setState({
      agentServiceVisibility: { claude: true, codex: true },
      launcherHiddenIds: [],
      crsmShowClaude: true,
      crsmShowCodex: true,
    });

    vi.resetModules();
    const { useSettingsStore: remoteWindowStore } = await import("../../src/stores/settingsStore");
    await remoteWindowStore.persist.rehydrate();

    await render(
      <LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="session-1" isActive={false} />,
    );
    await vi.waitFor(() => expect(host.textContent).toContain(claudeSession.preview));
    const claudeResumeBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes(claudeSession.preview),
    )!;

    const staleRaw = localStorage.getItem("mycmux-settings")!;
    remoteWindowStore.getState().setAgentServiceVisible("claude", false);

    const originalGetItem = Storage.prototype.getItem;
    const staleCacheSpy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key: string) {
      return this === localStorage && key === "mycmux-settings" ? staleRaw : originalGetItem.call(this, key);
    });
    try {
      await act(async () => {
        claudeResumeBtn.click();
      });
    } finally {
      staleCacheSpy.mockRestore();
    }

    expect(addSpy).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", { key: "mycmux-settings", storageArea: localStorage }));
    });
    expect(host.textContent).not.toContain(claudeSession.preview);
  });

  it("S1F2R-007: 切り離し設定を受領した後に履歴を再開しても、受領済みの値と保存バイトが保たれる", async () => {
    useSettingsStore.setState({
      nativePaneTearoutEnabled: true,
      macNativePaneTearoutEnabled: true,
      agentServiceVisibility: { claude: true },
      launcherHiddenIds: [],
      crsmShowClaude: true,
    });
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    await render(
      <LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="session-1" isActive={false} />,
    );
    await vi.waitFor(() => expect(host.textContent).toContain(claudeSession.preview));

    const persistedBytes = localStorage.getItem("mycmux-settings")!;
    await act(async () => {
      applyExternalStoreUpdate(useSettingsStore, {
        nativePaneTearoutEnabled: false,
        macNativePaneTearoutEnabled: false,
      });
    });
    expect(useSettingsStore.getState().nativePaneTearoutEnabled).toBe(false);
    expect(useSettingsStore.getState().macNativePaneTearoutEnabled).toBe(false);
    expect(localStorage.getItem("mycmux-settings")).toBe(persistedBytes);

    const claudeResumeBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes(claudeSession.preview),
    )!;
    await act(async () => {
      claudeResumeBtn.click();
    });

    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().nativePaneTearoutEnabled).toBe(false);
    expect(useSettingsStore.getState().macNativePaneTearoutEnabled).toBe(false);
    expect(localStorage.getItem("mycmux-settings")).toBe(persistedBytes);
  });

  it("S1F2R-008: 全体はオンのまま「再開する種類」または「続きから」セクションがオフになった履歴は起動せず、表示中の対照行だけ起動する", async () => {
    const addSpy = vi.spyOn(useWorkspaceLayoutStore.getState(), "addTabToPaneWithOptions").mockImplementation(() => {});
    useSettingsStore.setState({
      agentServiceVisibility: { claude: true, codex: true },
      crsmShowClaude: true,
      crsmShowCodex: true,
      launcherHiddenIds: [],
    });
    await render(
      <LauncherPane workspaceId="ws-1" paneId="pane-1" tabId="tab-1" sessionId="session-1" isActive={false} />,
    );
    await vi.waitFor(() => expect(host.textContent).toContain(claudeSession.preview));
    expect(host.textContent).toContain(codexSession.preview);

    const claudeResumeBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes(claudeSession.preview),
    )!;
    const codexResumeBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes(codexSession.preview),
    )!;

    // 1. 他窓で再開の種類 (crsmShowClaude) だけをオフにした場合、通知前のクリックでも起動回数は 0
    const persisted = JSON.parse(localStorage.getItem("mycmux-settings")!);
    persisted.state.crsmShowClaude = false;
    localStorage.setItem("mycmux-settings", JSON.stringify(persisted));

    await act(async () => {
      claudeResumeBtn.click();
    });
    expect(useSettingsStore.getState().crsmShowClaude).toBe(false);
    expect(host.textContent).not.toContain(claudeSession.preview);
    expect(addSpy).not.toHaveBeenCalled();

    // 2. 表示中の対照行 (Codex) は 1 回起動する
    await act(async () => {
      codexResumeBtn.click();
    });
    expect(addSpy).toHaveBeenCalledTimes(1);

    // 3. 「続きから」セクション自体 (launcherHiddenIds の "resume") がオフになった場合も起動回数は 0
    addSpy.mockClear();
    const codexResumeBtnAfter = [...host.querySelectorAll<HTMLButtonElement>("button")].find((btn) =>
      btn.textContent?.includes(codexSession.preview),
    )!;
    const persistedSectionOff = JSON.parse(localStorage.getItem("mycmux-settings")!);
    persistedSectionOff.state.launcherHiddenIds = ["resume"];
    localStorage.setItem("mycmux-settings", JSON.stringify(persistedSectionOff));
    await act(async () => {
      codexResumeBtnAfter.click();
    });
    expect(addSpy).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain(codexSession.preview);
  });
});
