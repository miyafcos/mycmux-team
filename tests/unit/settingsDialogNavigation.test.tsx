// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  dirs: { view: null, load: vi.fn(async () => {}), loading: false, scanning: false, error: null },
}));

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: vi.fn(async () => "0.90.16"),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    isMaximized: vi.fn(async () => false),
    onResized: vi.fn(async () => () => {}),
    toggleMaximize: vi.fn(async () => {}),
    minimize: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  }),
}));
vi.mock("@tauri-apps/api/path", () => ({
  homeDir: vi.fn(async () => "/projects"),
}));
vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: mocks.invoke,
  convertFileSrc: (filePath: string) => `asset://localhost/${encodeURIComponent(filePath)}`,
  Channel: class {},
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("../../src/components/layout/WindowControls", () => ({ WindowControls: () => null }));
vi.mock("../../src/stores/launcherDirsStore", () => ({
  useLauncherDirsStore: (select?: (state: typeof mocks.dirs) => unknown) =>
    select ? select(mocks.dirs) : mocks.dirs,
}));

import { LAUNCHABLE_AGENTS } from "../../src/lib/agentCatalog";
import { appearanceStrings } from "../../src/lib/appearanceStrings";
import { DEFAULT_THEME_BACKGROUND, isDefaultThemeBackground } from "../../src/lib/themeTweaks";
import { keybindingStrings } from "../../src/components/layout/keybindingStrings";
import TitleBar from "../../src/components/layout/TitleBar";
import { titleBarStrings } from "../../src/components/layout/titleBarStrings";
import { dashboardStrings } from "../../src/components/dashboard/dashboardStrings";
import { useDashboardViewStore } from "../../src/stores/dashboardViewStore";
import { DEFAULT_JEV_SETTINGS } from "../../src/stores/jevSettingsStore";
import { launcherTabStrings } from "../../src/components/settings/tabs/launcherTabStrings";
import { useAgentServiceDetectionStore } from "../../src/stores/agentServiceDetectionStore";
import { useAiSettingsStore } from "../../src/stores/aiSettingsStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { useThemeStore } from "../../src/stores/themeStore";
import { useUiStore } from "../../src/stores/uiStore";
import SettingsDialog, {
  resolveSettingsTabId,
  SETTINGS_SECTIONS,
  SETTINGS_TAB_ID_MAP,
  type ActiveSettingsTabId,
  type SettingsTabId,
} from "../../src/components/settings/SettingsDialog";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};

const installed = Object.fromEntries(LAUNCHABLE_AGENTS.map(({ target }) => [target, true]));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  useSettingsStore.setState({
    appearanceAdvancedOpen: false,
    agentServiceVisibility: {},
    launcherHiddenIds: [],
    notificationsEnabled: true,
    dispatchWatchdogEnabled: true,
    dispatchWatchdogNotify: true,
    presendReadingEnabled: false,
    codexAppServerExperimentEnabled: false,
    dshAcpExperimentEnabled: false,
  });
  useAiSettingsStore.setState({ aiEnabled: true });
  useThemeStore.getState().resetThemeTweaks();
  useUiStore.getState().clearRequestedSettingsTab();
  useAgentServiceDetectionStore.setState({ detection: { status: "success", installed } });
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "detect_agent_services") return { status: "success", installed };
    if (command === "get_test_profile") return "test-profile";
    if (command === "get_app_settings") return { ailog_mirror_full_text_root: null };
    if (command === "get_savepoint_storage_settings") {
      return {
        directory: "/projects/sample-savepoints",
        directory_exists: true,
        legacy_directory: "/projects/legacy-savepoints",
      };
    }
    if (command === "get_pocket_entry") {
      return { url: "", qr_svg: "", reachable: false };
    }
    if (command === "list_pets" || command === "list_quarantined_pets") return [];
    if (command === "get_jev_settings") return DEFAULT_JEV_SETTINGS;
    if (command === "claude_skills_status") {
      return {
        pack_version: "1.0.0",
        skills: [
          { name: "session-dispatch", state: "not-installed", installed_version: null },
          { name: "mycmux-bridge", state: "latest", installed_version: "1.0.0" },
        ],
        cli: { state: "latest", startup_update: null },
        prereq: {
          claude: { found: true, detail: "claude 1.0" },
          python: { found: true, detail: "Python 3.12" },
        },
        home: "/projects",
      };
    }
    if (command === "agent_hooks_status") {
      return {
        version: 2,
        providers: [
          { provider: "claude", enabled: false, state: "disabled" },
          { provider: "codex", enabled: true, state: "installed" },
          { provider: "grok", enabled: false, state: "disabled" },
        ],
      };
    }
    if (command === "get_wallpaper_cache_status") {
      return { entries: [], total_bytes: 0 };
    }
    if (command === "list_cli_accounts") {
      return {
        profiles: [],
        active: { claude: null, codex: null, grok: null },
        live: [],
        orphans: [],
        gemini: { signed_in: false, email: null, auth_type: null, error: null },
      };
    }
    if (command === "get_cli_launch_tokens" || command === "list_cli_account_homes") return [];
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function render(node: ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

function pressTitleButton(title: string) {
  const button = [...host.querySelectorAll("button")].find(item => item.title === title)!;
  // jsdom's click does not perform the browser's mousedown focus transfer.
  if (button.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))) button.focus();
  button.click();
}

it.each(["terminal", "composer", "new input"])("returns from the settings gear to the %s after Escape", async mode => {
  vi.useFakeTimers();
  try {
    await render(<TitleBar onOpenOnlinePanel={vi.fn()} />);
    const field = document.body.appendChild(document.createElement("textarea"));
    if (mode === "composer") field.dataset.composerSession = "original";
    else field.className = "xterm-helper-textarea";
    field.focus();
    await act(async () => pressTitleButton(titleBarStrings.settings));
    expect(document.activeElement?.closest('[role="dialog"]')).toBeTruthy();
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    const expected = mode === "new input" ? document.body.appendChild(document.createElement("input")) : field;
    if (mode === "new input") expected.focus();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(document.activeElement).toBe(expected);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["original", "another"])("restores a composer after dashboard return only to the same session (%s)", async destination => {
  const previous = useUiStore.getState();
  const foreground = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  try {
    useDashboardViewStore.getState().close();
    useUiStore.getState().setActivePaneId("original");
    await render(<TitleBar onOpenOnlinePanel={vi.fn()} />);
    const field = document.body.appendChild(document.createElement("textarea"));
    field.dataset.composerSession = "original";
    const terminal = document.body.appendChild(document.createElement("textarea"));
    terminal.className = "xterm-helper-textarea";
    field.focus();
    await act(async () => pressTitleButton(dashboardStrings.buttonTitle));
    expect(useDashboardViewStore.getState().open).toBe(true);
    // DashboardView clears the selection on entry and restores a visible terminal on exit.
    useUiStore.getState().setActivePaneId(null);
    await act(async () => {
      useDashboardViewStore.getState().close();
      useUiStore.getState().setActivePaneId(destination);
      terminal.focus();
    });
    expect(document.activeElement).toBe(destination === "original" ? field : terminal);
  } finally {
    foreground.mockRestore();
    await act(async () => {
      useDashboardViewStore.getState().close();
      useUiStore.setState(previous);
    });
  }
});

function navButtons(): HTMLButtonElement[] {
  return [...document.querySelectorAll<HTMLButtonElement>(".cmux-settings-nav-item")];
}

function activeNavButton(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(
    '.cmux-settings-nav-item[data-active-settings-tab="true"]',
  );
}

function activeNavLabel(): string | null {
  return activeNavButton()?.textContent?.trim() ?? null;
}

function settingsBody(): HTMLElement {
  const body = document.querySelector<HTMLElement>("[data-settings-tab-body]");
  if (!body) throw new Error("Settings body container [data-settings-tab-body] not found");
  return body;
}

async function clickNav(label: string) {
  const target = navButtons().find((btn) => btn.textContent?.trim() === label);
  if (!target) throw new Error(`Nav item not found: ${label}`);
  await act(async () => {
    target.click();
  });
}

const devTrialsButton = (scope: ParentNode) => [...scope.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")]
  .find((button) => button.closest(".cmux-set-row")?.textContent?.includes("接続の確認と開発者向けの機能"))!;

describe("SPEC-S1 / S1F: 設定ダイアログのナビゲーション・フォーカス・接続試験・外観リセット・辞書接続", () => {
  it("lists the dialog's sections and tabs in the README", () => {
    const readme = readFileSync("README.md", "utf8");
    const tabs = SETTINGS_SECTIONS.flatMap((section) =>
      section.tabs.map((tab) => [section.label, tab.label]));
    const cells = (from: string, to: string) =>
      readme.slice(readme.indexOf(from), readme.indexOf(to))
        .split(/\r?\n/)
        .filter((line) => line.startsWith("| "))
        .slice(2)
        .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
    const overview = cells("## 14. 見た目と設定", "### 目に合う配色にしたい");
    const appendix = cells("## 付録 E 設定タブと項目", "## 付録 F");

    expect(overview.map((row) => row.slice(0, 2))).toEqual(tabs);
    expect([...new Set(appendix.map((row) => row[0].replace(/ \(.*\)$/, "")))])
      .toEqual(tabs.map(([, tab]) => tab));
    const count = `${SETTINGS_SECTIONS.length} セクション`;
    expect(readme).toContain(`設定 (⚙) は ${count}・${tabs.length} タブ`);
    expect(readme).toContain(`${count} / ${tabs.length} タブ`);
    expect(readme).not.toContain("通知・配置・入力");
  });

  it("S1R-008・014・015: 正本の4分類・13画面が aria-current 付きで切り替わり、本文領域内に画面固有の要素が出る", async () => {
    expect(
      SETTINGS_SECTIONS.map((section) => ({
        label: section.label,
        tabs: section.tabs.map((tab) => [tab.id, tab.label]),
      })),
    ).toEqual([
      {
        label: "見た目",
        tabs: [
          ["appearance", "外観"],
          ["pet", "キャラ"],
        ],
      },
      {
        label: "タブと操作",
        tabs: [
          ["tabsAndInput", "タブと入力"],
          ["notifications", "通知"],
          ["keybindings", "キーボードショートカット"],
        ],
      },
      {
        label: "エージェントと AI",
        tabs: [
          ["launcher", "起動メニューと再開"],
          ["usage", "アカウント・使用量"],
          ["features", "作業の補助と自動化"],
        ],
      },
      {
        label: "連携とシステム",
        tabs: [
          ["integrations", "スキル"],
          ["savepoints", "セーブポイント"],
          ["pocket", "スマホから使う"],
          ["appInfo", "アプリ情報"],
        ],
      },
    ]);

    await render(<SettingsDialog onClose={vi.fn()} onOpenOnlinePanel={vi.fn()} />);

    const expectedScreens: Array<[ActiveSettingsTabId, string, string]> = [
      ["appearance", "外観", "文字サイズ"],
      ["pet", "キャラ", "キャラを出す"],
      ["tabsAndInput", "タブと入力", "タブの下に入力欄を出す"],
      ["notifications", "通知", "右下のお知らせ"],
      ["keybindings", "キーボードショートカット", keybindingStrings.title],
      ["launcher", "起動メニューと再開", "前の配置に戻す"],
      ["usage", "アカウント・使用量", "OpenRouter の API キー"],
      ["features", "作業の補助と自動化", "右下のお知らせ"],
      ["integrations", "スキル", "Claude Code のスキル"],
      ["savepoints", "セーブポイント", "保存先"],
      ["pocket", "スマホから使う", "Tailscale"],
      ["appInfo", "アプリ情報", "フォントのライセンス"],
    ];

    expect(navButtons().map((btn) => btn.textContent?.trim())).toEqual(
      expectedScreens.map(([, label]) => label),
    );

    for (const [expectedId, label, bodyMarker] of expectedScreens) {
      await clickNav(label);
      expect(activeNavLabel()).toBe(label);
      expect(activeNavButton()?.getAttribute("aria-current")).toBe("page");
      expect(navButtons().filter((btn) => btn.getAttribute("aria-current") === "page")).toHaveLength(1);
      const body = settingsBody();
      expect(body.getAttribute("data-settings-tab-body")).toBe(expectedId);
      expect(body.textContent).toContain(bodyMarker);

      if (expectedId === "savepoints") {
        // S1R-014: Each explanation must accompany the directory it describes.
        const rows = [...body.querySelectorAll(".cmux-set-row")];
        const storageRow = (name: string) => rows.find(
          (row) => row.querySelector(".cmux-set-name")?.textContent === name,
        );
        const current = storageRow("保存先");
        expect(current?.querySelector("code")?.textContent).toBe("/projects/sample-savepoints");
        expect(current?.querySelector(".cmux-set-note")?.textContent).toBe(
          "この PC の中だけに残る (人へ渡すのは、選んで渡した物だけ)",
        );
        const legacy = storageRow("前の保存先");
        expect(legacy?.querySelector("code")?.textContent).toBe("/projects/legacy-savepoints");
        expect(legacy?.querySelector(".cmux-set-note")?.textContent).toBe("前の記録はそのまま残る");
        expect(body.querySelector("ul")).toBeNull();
      }
      if (expectedId === "pocket") {
        // 未配信時の本文固有要素（更新ボタン）を検査
        expect([...body.querySelectorAll("button")].map((b) => b.textContent)).toContain("確かめ直す");
      }
    }

    // 配信中のスマホ画面では本文内に QR SVG と URLをコピー ボタンが出ること
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "get_pocket_entry") {
        return {
          url: "https://hokuto.example.test/pocket/",
          qr_svg: '<svg data-testid="pocket-qr"><rect width="10" height="10" /></svg>',
          reachable: true,
        };
      }
      return null;
    });
    await clickNav("外観");
    await clickNav("スマホから使う");
    expect(settingsBody().querySelector('svg[data-testid="pocket-qr"]')).not.toBeNull();
    expect([...settingsBody().querySelectorAll("button")].map((b) => b.textContent)).toEqual([
      "URL をコピー",
      "確かめ直す",
    ]);
  });

  it("S1R-008: 旧ID (resume / agentServices) を含む全 SettingsTabId が実際の TitleBar 経由で正しい画面本文を開く", async () => {
    const expectedById: Record<SettingsTabId, [ActiveSettingsTabId, string, string]> = {
      appearance: ["appearance", "外観", "文字サイズ"],
      pet: ["pet", "キャラ", "キャラを出す"],
      tabsAndInput: ["tabsAndInput", "タブと入力", "タブの下に入力欄を出す"],
      notifications: ["notifications", "通知", "右下のお知らせ"],
      keybindings: ["keybindings", "キーボードショートカット", keybindingStrings.title],
      launcher: ["launcher", "起動メニューと再開", "起動メニューに出す物"],
      resume: ["launcher", "起動メニューと再開", "一覧に出す会話"],
      agentServices: ["usage", "アカウント・使用量", "使うサービス"],
      ai: ["features", "作業の補助と自動化", "AI 連携"],
      automation: ["features", "作業の補助と自動化", "右下のお知らせ"],
      features: ["features", "作業の補助と自動化", "右下のお知らせ"],
      usage: ["usage", "アカウント・使用量", "OpenRouter の API キー"],
      integrations: ["integrations", "スキル", "Claude Code のスキル"],
      savepoints: ["savepoints", "セーブポイント", "保存先"],
      pocket: ["pocket", "スマホから使う", "Tailscale"],
      appInfo: ["appInfo", "アプリ情報", "フォントのライセンス"],
    };

    expect(resolveSettingsTabId(undefined)).toBe("appearance");
    await render(<TitleBar onOpenOnlinePanel={vi.fn()} onOpenCrsmPalette={vi.fn()} />);

    for (const [inputId, [expectedActiveId, expectedLabel, bodyMarker]] of Object.entries(expectedById) as Array<
      [SettingsTabId, [ActiveSettingsTabId, string, string]]
    >) {
      expect(SETTINGS_TAB_ID_MAP[inputId]).toBe(expectedActiveId);
      expect(resolveSettingsTabId(inputId)).toBe(expectedActiveId);

      await act(async () => {
        useUiStore.getState().requestSettingsTab(inputId);
      });
      expect(useUiStore.getState().requestedSettingsTab).toBeNull();
      expect(activeNavLabel()).toBe(expectedLabel);
      expect(activeNavButton()?.getAttribute("aria-current")).toBe("page");
      expect(settingsBody().getAttribute("data-settings-tab-body")).toBe(expectedActiveId);
      expect(settingsBody().textContent).toContain(bodyMarker);
    }
  });

  it("S1R-006・013: 外観の「背景だけ」はアクセント色を保って背景だけ戻し、描画方式と画面名の辞書が1か所に結線されている", async () => {
    const appearanceSource = readFileSync(
      resolve(process.cwd(), "src/components/settings/tabs/AppearanceTab.tsx"),
      "utf8",
    );
    const settingsDialogSource = readFileSync(
      resolve(process.cwd(), "src/components/settings/SettingsDialog.tsx"),
      "utf8",
    );
    for (const key of ["rendererHeading", "rendererAuto", "rendererDom", "rendererWebgl", "rendererHint"] as const) {
      expect(appearanceSource).toContain(`appearanceStrings.${key}`);
      expect(appearanceSource).not.toContain(appearanceStrings[key]);
    }
    expect(settingsDialogSource).toContain("launcherTabStrings.tabLabel");
    expect(launcherTabStrings.tabLabel).toBe("起動メニューと再開");

    useSettingsStore.setState({ appearanceAdvancedOpen: true });
    useThemeStore.getState().setThemeTweakColor("chrome.accent", "#ff5500");
    useThemeStore.getState().setThemeBackground({
      mode: "image",
      imagePath: "/projects/wallpaper.png",
      panelOpacity: 0.35,
      terminalOpacity: 0.25,
    });
    expect(useThemeStore.getState().themeTweaks.colors["chrome.accent"]).toBe("#ff5500");
    expect(isDefaultThemeBackground(useThemeStore.getState().themeTweaks.background)).toBe(false);

    await render(<SettingsDialog initialTab="appearance" onClose={vi.fn()} onOpenOnlinePanel={vi.fn()} />);

    const body = settingsBody();
    expect(body.querySelectorAll('[role="group"][aria-label="文字の後ろの濃さ"]')).toHaveLength(1);
    const resetRow = [...body.querySelectorAll(".cmux-set-row")].find(
      (row) => row.querySelector(".cmux-set-name")?.textContent === "初めに戻す",
    )!;
    const [resetBgBtn, resetAllBtn] = [...resetRow.querySelectorAll<HTMLButtonElement>("button")];
    expect([resetBgBtn.textContent, resetAllBtn.textContent]).toEqual(["背景だけ", "色と背景"]);
    expect(resetBgBtn.disabled).toBe(false);
    expect(resetAllBtn.disabled).toBe(false);

    // 「背景だけ」で背景は初期値に戻り、アクセント色はそのまま残る
    await act(async () => {
      resetBgBtn.click();
    });
    expect(useThemeStore.getState().themeTweaks.colors["chrome.accent"]).toBe("#ff5500");
    expect(useThemeStore.getState().themeTweaks.background).toMatchObject({
      mode: DEFAULT_THEME_BACKGROUND.mode,
      surfacePolicy: "direct-v2",
      panelOpacity: 0.89,
      terminalOpacity: 0.94,
    });
    expect(isDefaultThemeBackground(useThemeStore.getState().themeTweaks.background)).toBe(true);
    expect(useThemeStore.getState().themeTweaks.background).not.toHaveProperty("backgroundCustomized");
    expect(resetBgBtn.disabled).toBe(true);
    expect(resetAllBtn.disabled).toBe(false);

    // 「色と背景」でアクセント色も戻る
    await act(async () => {
      resetAllBtn.click();
    });
    expect(useThemeStore.getState().themeTweaks.colors["chrome.accent"]).toBeUndefined();
    expect(resetAllBtn.disabled).toBe(true);
  });

  it("S1R-007: 「通知」の画面間リンクでフォーカスが行き先の右下のお知らせのスイッチへ移る", async () => {
    await render(<SettingsDialog initialTab="notifications" onClose={vi.fn()} onOpenOnlinePanel={vi.fn()} />);
    expect(activeNavLabel()).toBe("通知");

    const toAutomation = [...settingsBody().querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "開く",
    )!;
    toAutomation.focus();
    expect(document.activeElement).toBe(toAutomation);
    await act(async () => {
      toAutomation.click();
    });

    expect(activeNavLabel()).toBe("作業の補助と自動化");
    expect(document.activeElement).not.toBe(document.body);
    expect(settingsBody().contains(document.activeElement)).toBe(true);
    expect(document.activeElement?.id).toBe("cmux-delegation-watch-notify-heading");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("右下のお知らせ");
  });

  it("S1R-003: 「接続の確認と開発者向けの機能」は初回展開で読み込み、同じ画面内で畳んでも DSH 停止を呼ばず下書きを保ち、別画面へ離れると停止する", async () => {
    const ownedRun = {
      runId: "synthetic-run-1",
      generation: 1,
      convId: "synthetic-dsh-conv",
      cwd: "/projects/hokuto-sample",
    };
    let dshActivity: "quiescent" | "pending" = "quiescent";
    useSettingsStore.setState({
      dshAcpExperimentEnabled: true,
      codexAppServerExperimentEnabled: true,
    });
    const baseInvoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === "dsh_acp_status") {
        return {
          version: 1,
          enabled: true,
          run: ownedRun,
          process: "running",
          activity: dshActivity,
          sessionClosed: false,
          read: null,
          delivery: null,
          permissions: [],
        };
      }
      if (command === "dsh_acp_stop_owned") return { ...ownedRun, process: "exited" };
      if (command === "codex_app_server_status") {
        return {
          version: 1,
          processState: "notStarted",
          agentState: "notLoaded",
          enabled: true,
          read: null,
          features: [],
          delivery: null,
          configuration: { requested: {}, observed: null },
          events: [],
          usage: null,
          cliVersion: null,
        };
      }
      if (command === "agent_adapter_capabilities") return { version: 1, adapters: [] };
      return baseInvoke(command, ...args);
    });

    await render(<SettingsDialog initialTab="appInfo" onClose={vi.fn()} onOpenOnlinePanel={vi.fn()} />);

    const countCalls = (cmd: string) => mocks.invoke.mock.calls.filter((call) => call[0] === cmd).length;
    expect(countCalls("dsh_acp_status")).toBe(0);
    expect(countCalls("codex_app_server_status")).toBe(0);

    const devTrials = devTrialsButton(settingsBody());
    expect(devTrials.getAttribute("aria-expanded")).toBe("false");

    const setOpen = async (open: boolean) => {
      if ((devTrials.getAttribute("aria-expanded") === "true") !== open) await act(async () => devTrials.click());
    };

    // 1. 初回展開で初めて状態取得が走り、自窓から明示接続すると所有権を得る
    useSettingsStore.setState({ dshAcpExecutablePath: "/projects/bin/dsh" });
    let dshStarted = false;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === "dsh_acp_set_enabled") return {
        version: 1, enabled: true, run: dshStarted ? ownedRun : null, process: dshStarted ? "running" : "notStarted",
        activity: dshActivity, sessionClosed: false, read: null, delivery: null, permissions: [],
      };
      if (command === "dsh_acp_start") {
        dshStarted = true;
        return {
          version: 1, enabled: true, run: ownedRun, process: "running",
          activity: dshActivity, sessionClosed: false, read: null, delivery: null, permissions: [],
        };
      }
      if (command === "dsh_acp_status") {
        return {
          version: 1,
          enabled: true,
          run: dshStarted ? ownedRun : null,
          process: dshStarted ? "running" : "notStarted",
          activity: dshActivity,
          sessionClosed: false,
          read: null,
          delivery: null,
          permissions: [],
        };
      }
      if (command === "dsh_acp_stop_owned") return { version: 1, enabled: true, run: ownedRun, process: "exited", activity: "quiescent", sessionClosed: false, read: null, delivery: null, permissions: [] };
      if (command === "codex_app_server_status") {
        return {
          version: 1,
          processState: "notStarted",
          agentState: "notLoaded",
          enabled: true,
          read: null,
          features: [],
          delivery: null,
          configuration: { requested: {}, observed: null },
          events: [],
          usage: null,
          cliVersion: null,
        };
      }
      if (command === "agent_adapter_capabilities") return { version: 1, adapters: [] };
      return baseInvoke(command, ...args);
    });

    await setOpen(true);
    expect(countCalls("dsh_acp_status")).toBe(1);
    expect(countCalls("codex_app_server_status")).toBe(1);
    expect(countCalls("dsh_acp_stop_owned")).toBe(0);

    const dshCwdInput = settingsBody().querySelector<HTMLInputElement>('input[aria-label="dsh 作業フォルダ"]')!;
    await act(async () => {
      const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setInputValue.call(dshCwdInput, "/projects/hokuto-sample");
      dshCwdInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const connectBtn = [...settingsBody().querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "新しい会話に接続",
    )!;
    await act(async () => {
      connectBtn.click();
    });
    expect(countCalls("dsh_acp_start")).toBe(1);

    // 2. Codex と DSH の両方に未送信の下書きを入力し、DSH を pending に進める
    const codexCwdInput = settingsBody().querySelector<HTMLInputElement>('input[aria-label="試験の作業フォルダ"]')!;
    const dshPromptInput = settingsBody().querySelector<HTMLTextAreaElement>('textarea[aria-label="dsh 試験のメッセージ"]')!;
    await act(async () => {
      const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      const setTextareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setInputValue.call(codexCwdInput, "/projects/sample-codex-draft");
      codexCwdInput.dispatchEvent(new Event("input", { bubbles: true }));
      setTextareaValue.call(dshPromptInput, "北斗学院の接続確認ドラフト");
      dshPromptInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(codexCwdInput.value).toBe("/projects/sample-codex-draft");
    expect(dshPromptInput.value).toBe("北斗学院の接続確認ドラフト");
    dshActivity = "pending";

    // 3. 同じアプリ情報画面の中で折りたたむ: 停止要求は走らず、再展開しても下書きが残る
    await setOpen(false);
    expect(countCalls("dsh_acp_stop_owned")).toBe(0);

    await setOpen(true);
    expect(countCalls("dsh_acp_stop_owned")).toBe(0);
    expect(settingsBody().querySelector<HTMLInputElement>('input[aria-label="試験の作業フォルダ"]')!.value).toBe(
      "/projects/sample-codex-draft",
    );
    expect(settingsBody().querySelector<HTMLTextAreaElement>('textarea[aria-label="dsh 試験のメッセージ"]')!.value).toBe(
      "北斗学院の接続確認ドラフト",
    );

    // 4. アプリ情報画面から離れると自窓が開始した接続に対してのみ dsh_acp_stop_owned が走る
    await clickNav("外観");
    expect(mocks.invoke).toHaveBeenCalledWith("dsh_acp_stop_owned", { expectedRun: ownedRun });
  });

  it("S1FR-001: 模擬2窓で窓Bが接続試験を畳んだ後に窓Aが開始したDSH接続は、窓Bが別画面へ移っても止まらず窓Aだけが止める", async () => {
    vi.useFakeTimers();
    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    const portalA = document.createElement("div");
    portalA.setAttribute("data-cmux-themed-root", "true");
    const portalB = document.createElement("div");
    portalB.setAttribute("data-cmux-themed-root", "true");
    document.body.append(portalA, hostA, portalB, hostB);
    const rootA = createRoot(hostA);
    const rootB = createRoot(hostB);

    const runA = {
      runId: "synthetic-window-a-run",
      generation: 1,
      convId: "synthetic-window-a-conv",
      cwd: "/projects/hokuto-window-a",
    };
    let activeRun: typeof runA | null = null;
    const stopCalls: unknown[] = [];
    useSettingsStore.setState({
      dshAcpExperimentEnabled: true,
      dshAcpExecutablePath: "/projects/bin/dsh",
    });

    const baseInvoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => {
      if (command === "dsh_acp_set_enabled") {
        return {
          version: 1, enabled: true, run: activeRun, process: activeRun ? "running" : "notStarted",
          activity: activeRun ? "pending" : "quiescent", sessionClosed: false, read: null, delivery: null, permissions: [],
        };
      }
      if (command === "dsh_acp_start") {
        activeRun = runA;
        return {
          version: 1, enabled: true, run: activeRun, process: "running",
          activity: "quiescent", sessionClosed: false, read: null, delivery: null, permissions: [],
        };
      }
      if (command === "dsh_acp_status") {
        return {
          version: 1, enabled: true, run: activeRun, process: activeRun ? "running" : "notStarted",
          activity: activeRun ? "pending" : "quiescent", sessionClosed: false, read: null, delivery: null, permissions: [],
        };
      }
      if (command === "dsh_acp_stop_owned") {
        stopCalls.push(args[0]);
        activeRun = null;
        return {
          version: 1, enabled: true, run: runA, process: "exited",
          activity: "quiescent", sessionClosed: false, read: null, delivery: null, permissions: [],
        };
      }
      if (command === "codex_app_server_status") {
        return {
          version: 1, processState: "notStarted", agentState: "notLoaded", enabled: false, read: null,
          features: [], delivery: null, configuration: { requested: {}, observed: null }, events: [], usage: null, cliVersion: null,
        };
      }
      if (command === "agent_adapter_capabilities") return { version: 1, adapters: [] };
      return baseInvoke(command, ...args);
    });

    try {
      // 窓Bだけ先に開いて「接続の確認と開発者向けの機能」を展開→折りたたむ (開始操作0回)
      document.body.replaceChildren(portalB, hostB);
      await act(async () => {
        rootB.render(<SettingsDialog initialTab="appInfo" onClose={vi.fn()} onOpenOnlinePanel={vi.fn()} />);
      });
      const dialogB = document.querySelectorAll<HTMLElement>('.cmux-overlay-panel[role="dialog"]')[0]!;
      expect(dialogB).toBeDefined();
      const devTrialsB = devTrialsButton(dialogB);
      await act(async () => devTrialsB.click());
      await act(async () => devTrialsB.click());
      expect(stopCalls).toHaveLength(0);

      // 次に窓Aもマウントして DSH 接続を開始する
      document.body.append(portalA, hostA);
      await act(async () => {
        rootA.render(<SettingsDialog initialTab="appInfo" onClose={vi.fn()} onOpenOnlinePanel={vi.fn()} />);
      });
      const dialogA = document.querySelectorAll<HTMLElement>('.cmux-overlay-panel[role="dialog"]')[1]!;
      expect(dialogA).toBeDefined();
      await act(async () => devTrialsButton(dialogA).click());
      const cwdA = dialogA.querySelector<HTMLInputElement>('input[aria-label="dsh 作業フォルダ"]')!;
      await act(async () => {
        const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setVal.call(cwdA, "/projects/hokuto-window-a");
        cwdA.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const startBtnA = [...dialogA.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent === "新しい会話に接続",
      )!;
      await act(async () => {
        startBtnA.click();
      });
      expect(activeRun).toEqual(runA);

      // 1秒以上進めて畳まれた窓Bの定期ポーリングに共有の「実行中」状態を観測させる
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
      expect(devTrialsB.getAttribute("aria-expanded")).toBe("false");

      // S1F2R-003: 観察のみの窓Bを開いても「別のウィンドウで接続中」と表示され、停止ボタンからは窓Aの接続を止められない
      await act(async () => devTrialsB.click());
      expect(dialogB.textContent).toContain("接続：別のウィンドウで接続中");
      expect(dialogA.textContent).toContain("接続：接続中");
      const stopBtnB = [...dialogB.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent === "dsh を止める",
      )!;
      const stopBtnA = [...dialogA.querySelectorAll<HTMLButtonElement>("button")].find(
        (b) => b.textContent === "dsh を止める",
      )!;
      expect(stopBtnB.disabled).toBe(true);
      expect(stopBtnA.disabled).toBe(false);
      await act(async () => {
        stopBtnB.click();
      });
      expect(stopCalls).toHaveLength(0);

      // 窓Bが「通知」画面へ移動して DshAcpSection をアンマウントしても、窓Aの接続は止めない
      const navNotifyB = [...dialogB.querySelectorAll<HTMLButtonElement>(".cmux-settings-nav-item")].find(
        (btn) => btn.textContent?.trim() === "通知",
      )!;
      await act(async () => {
        navNotifyB.click();
      });
      expect(stopCalls).toHaveLength(0);
      expect(activeRun).toEqual(runA);

      // 所有者である窓Aが画面を離れたときだけ停止要求が1回出る
      const navNotifyA = [...dialogA.querySelectorAll<HTMLButtonElement>(".cmux-settings-nav-item")].find(
        (btn) => btn.textContent?.trim() === "通知",
      )!;
      await act(async () => {
        navNotifyA.click();
      });
      expect(stopCalls).toEqual([{ expectedRun: runA }]);
    } finally {
      act(() => {
        rootA.unmount();
        rootB.unmount();
      });
      hostA.remove();
      hostB.remove();
      portalA.remove();
      portalB.remove();
      vi.useRealTimers();
    }
  });

  it("S1FR-006: 設定を開いたまま左ナビで別画面へ移った後、同じID (launcher / resume) を再要求しても目的の画面へ戻る", async () => {
    await render(<TitleBar onOpenOnlinePanel={vi.fn()} onOpenCrsmPalette={vi.fn()} />);

    await act(async () => {
      useUiStore.getState().requestSettingsTab("launcher");
    });
    expect(activeNavLabel()).toBe("起動メニューと再開");
    expect(settingsBody().getAttribute("data-settings-tab-body")).toBe("launcher");

    await clickNav("通知");
    expect(activeNavLabel()).toBe("通知");
    expect(settingsBody().getAttribute("data-settings-tab-body")).toBe("notifications");

    await act(async () => {
      useUiStore.getState().requestSettingsTab("launcher");
    });
    expect(useUiStore.getState().requestedSettingsTab).toBeNull();
    expect(activeNavLabel()).toBe("起動メニューと再開");
    expect(settingsBody().getAttribute("data-settings-tab-body")).toBe("launcher");

    // 旧ID (resume) と手動移動の組み合わせでも再度ランチャーと再開へ切り替わる
    await clickNav("通知");
    expect(activeNavLabel()).toBe("通知");
    await act(async () => {
      useUiStore.getState().requestSettingsTab("resume");
    });
    expect(activeNavLabel()).toBe("起動メニューと再開");
    expect(settingsBody().getAttribute("data-settings-tab-body")).toBe("launcher");
  });

  it("S1FR-007: 移動した設定項目（エージェント連携hook・Claudeスキル・進捗診断チェック・自動命名）が移動先に1回ずつ存在し旧位置に残らない", async () => {
    // 連携を変えられるのは普段の版だけ (試用版の表示は agentIntegrationsSection.test.tsx)
    const baseInvoke = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string, ...args: unknown[]) => (
      command === "get_test_profile" ? null : baseInvoke(command, ...args)
    ));
    await render(<SettingsDialog initialTab="integrations" onClose={vi.fn()} onOpenOnlinePanel={vi.fn()} />);

    // 1. スキルには連携を残さず、アカウント・使用量にだけサービス表と連携の操作を出す
    let body = settingsBody();
    const skillsSections = body.querySelectorAll('section[aria-label="Claude Code のスキル"]');
    expect(skillsSections).toHaveLength(1);
    expect([...skillsSections[0].querySelectorAll("button")].map((b) => b.textContent)).toContain("入れる");
    expect(body.querySelector('section[aria-label="エージェント連携"]')).toBeNull();

    await clickNav("アカウント・使用量");
    body = settingsBody();
    expect(body.querySelectorAll('[role="group"][aria-label="アカウント別の使用量"]')).toHaveLength(1);
    const hooksSections = body.querySelectorAll('section[aria-label="エージェント連携"]');
    expect(hooksSections).toHaveLength(1);
    expect(hooksSections[0].querySelectorAll('[role="group"]')).toHaveLength(3);
    expect(body.querySelector('section[aria-label="Claude Code のスキル"]')).toBeNull();

    await clickNav("起動メニューと再開");
    expect(settingsBody().querySelector('section[aria-label="エージェント連携"]')).toBeNull();
    expect(settingsBody().textContent).not.toContain("使うサービス");

    // 2. 作業の補助と自動化には移動済みの連携・スキル・接続試験が残らず、名前の自動付けは 1 回だけ出る
    await clickNav("作業の補助と自動化");
    body = settingsBody();
    expect(body.querySelector('section[aria-label="エージェント連携"]')).toBeNull();
    expect(body.querySelector('section[aria-label="Claude Code のスキル"]')).toBeNull();
    expect(body.querySelector('section[aria-label="Codex の接続試験"]')).toBeNull();
    expect(body.textContent).not.toContain("DeepSeek Harness の接続試験");
    expect(body.querySelectorAll('[role="switch"][aria-label="タブの名前を自動で付ける"]')).toHaveLength(1);

    // 3. 通知・タブと入力（旧位置）には進捗診断チェックが無く、タブと入力に自動命名は残らない
    await clickNav("通知");
    expect(settingsBody().textContent).not.toContain("端末の表示の進み具合を診断用に記録する");
    await clickNav("タブと入力");
    body = settingsBody();
    expect(body.textContent).not.toContain("端末の表示の進み具合を診断用に記録する");
    const autoNamingCheckboxes = [...body.querySelectorAll("label")].filter(
      (label) =>
        label.textContent?.includes("タブの自動命名")
        || label.textContent?.includes("ワークスペース名を中身から自動で付ける"),
    );
    expect(autoNamingCheckboxes).toHaveLength(0);

    // 4. アプリ情報 > 接続の確認と開発者向けの機能に診断チェックが1個だけあり、操作でストアが更新される
    await clickNav("アプリ情報");
    body = settingsBody();
    await act(async () => devTrialsButton(body).click());
    const diagLabels = [...body.querySelectorAll("label")].filter((label) =>
      label.textContent?.includes("端末の表示の進み具合を診断用に記録する"),
    );
    expect(diagLabels).toHaveLength(1);
    const diagInput = diagLabels[0].querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(diagInput.checked).toBe(false);
    await act(async () => {
      diagInput.click();
    });
    expect(useSettingsStore.getState().terminalProgressDiagnosticsEnabled).toBe(true);
    expect(body.querySelectorAll('section[aria-label="Codex の接続試験"]')).toHaveLength(1);
  });

  it("S1FR-009: 通知の「開く」から、オフの見守りと通知を一緒にオンにできる", async () => {
    useSettingsStore.setState({ dispatchWatchdogEnabled: false, dispatchWatchdogNotify: false });
    await render(<SettingsDialog initialTab="notifications" onClose={vi.fn()} onOpenOnlinePanel={vi.fn()} />);

    const toFeatures = [...settingsBody().querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent === "開く",
    )!;
    await act(async () => {
      toFeatures.click();
    });
    expect(activeNavLabel()).toBe("作業の補助と自動化");
    expect(document.activeElement?.id).toBe("cmux-delegation-watch-notify-heading");
    const notice = document.activeElement as HTMLButtonElement;
    expect(notice.getAttribute("aria-label")).toBe("右下のお知らせ");
    expect(notice.getAttribute("aria-checked")).toBe("false");
    await act(async () => notice.click());
    expect(notice.getAttribute("aria-checked")).toBe("true");
    expect(useSettingsStore.getState()).toMatchObject({
      dispatchWatchdogEnabled: true, dispatchWatchdogNotify: true, notificationsEnabled: true,
    });
  });
});
