// @vitest-environment jsdom
// Everything the launch-menu half of "起動メニューと再開" can do, written down
// before the screen was rearranged so that none of it gets lost.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const done = () => vi.fn(async (..._args: unknown[]) => true);
  return {
    invoke: vi.fn(),
    pick: vi.fn(),
    dirs: {
      view: null as import("../../src/lib/ipc").LauncherDirsView | null,
      loading: false,
      scanning: false,
      error: null as string | null,
      load: done(),
      setSectionLabel: done(),
      addEntry: done(),
      updateEntry: done(),
      removeEntry: done(),
      moveEntry: done(),
      pinEntry: done(),
      ignorePath: done(),
      unignorePath: done(),
      exportRoots: done(),
      scanNow: done(),
      upsertRule: done(),
      deleteRule: done(),
      setRuleEnabled: done(),
      setRuleMode: done(),
      registerCandidate: done(),
    },
  };
});

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  invoke: mocks.invoke,
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.pick, save: vi.fn() }));
vi.mock("../../src/stores/launcherDirsStore", () => ({
  useLauncherDirsStore: (select?: (state: typeof mocks.dirs) => unknown) =>
    select ? select(mocks.dirs) : mocks.dirs,
}));

import { LAUNCHABLE_AGENTS } from "../../src/lib/agentCatalog";
import { useAgentServiceDetectionStore } from "../../src/stores/agentServiceDetectionStore";
import { useSettingsStore } from "../../src/stores/settingsStore";
import { LauncherTab } from "../../src/components/settings/tabs/LauncherTab";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const installed = Object.fromEntries(LAUNCHABLE_AGENTS.map(({ target }) => [target, true]));

function view(): import("../../src/lib/ipc").LauncherDirsView {
  return {
    json_path: "/projects/.mycmux/launcher-dirs.json",
    roots_txt_path: "/projects/.mycmux/launch-roots.txt",
    home_path: "/projects",
    test_profile_active: false,
    entries_exist: [["e-one", true], ["e-two", false], ["e-auto", true]],
    doc: {
      version: 1,
      sections: [{ id: "dev", label: "開発" }, { id: "anken", label: "案件" }],
      entries: [
        { id: "e-one", section: "dev", path: "/projects/hikari-one", label: "ひかり一", source: "manual", added_at: "2026-11-01T00:00:00Z" },
        { id: "e-two", section: "dev", path: "/projects/hikari-two", label: "ひかり二", source: "manual", added_at: "2026-11-02T00:00:00Z" },
        { id: "e-auto", section: "dev", path: "/projects/hokuto-auto", label: "北斗自動", source: "auto", added_at: "2026-11-03T00:00:00Z", signal: "git", seen_at: "2026-11-04" },
      ],
      ignored_paths: ["/projects/tmp-check"],
      rules: [{ id: "r1", section: "dev", type: "session-cwd", mode: "suggest", enabled: true, window_days: 30, max: 20 }],
      last_scan: {
        at: "2026-11-05T00:00:00Z",
        duration_ms: 10,
        results: { r1: { count: 1, truncated: false, error: null } },
        candidates: [
          { path: "/projects/hokuto-new", label: "北斗の新しい場所", section: "dev", signal: "session", seen_at: "2026-11-04", rule_id: "r1", source: "rule" },
        ],
        more: 0,
      },
      export: { roots_txt_mtime_ms: null, roots_txt_written_at: null, last_external_merge_at: null } as never,
    },
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  localStorage.clear();
  vi.clearAllMocks();
  mocks.dirs.view = view();
  mocks.dirs.loading = false;
  mocks.pick.mockResolvedValue("/projects/picked");
  mocks.invoke.mockImplementation(async (command: string) =>
    command === "detect_agent_services" ? { status: "success", installed } : null);
  useSettingsStore.setState({ agentServiceVisibility: {}, launcherHiddenIds: [] });
  useAgentServiceDetectionStore.setState({ detection: { status: "success", installed } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<LauncherTab />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const hidden = () => useSettingsStore.getState().launcherHiddenIds;
const all = <E extends Element = HTMLElement>(selector: string, scope: ParentNode = host) =>
  [...scope.querySelectorAll<E>(selector)];

/** The setting row whose name is exactly `name`. */
function row(name: string): HTMLElement {
  const found = all(".cmux-set-name").find((node) => node.textContent === name)?.closest<HTMLElement>(".cmux-set-row");
  if (!found) throw new Error(`no row named ${name}`);
  return found;
}

/** The part a row opens under itself; what failed on the row may stand in between. */
function detail(name: string): HTMLElement {
  let next = row(name).nextElementSibling;
  if (next?.getAttribute("role") === "alert") next = next.nextElementSibling;
  if (!(next instanceof HTMLElement) || !next.classList.contains("cmux-set-detail")) throw new Error(`${name} is closed`);
  return next;
}

function control(scope: ParentNode, name: string): HTMLButtonElement {
  const found = all<HTMLButtonElement>("button", scope).find(
    (node) => (node.getAttribute("aria-label") ?? node.textContent?.replace(/[▲▼]$/, "")) === name,
  );
  if (!found) throw new Error(`no button ${name}`);
  return found;
}

async function press(node: HTMLElement) {
  await act(async () => { node.click(); });
}

const renaming = () => host.querySelector<HTMLInputElement>('input[aria-label="クリックで表示名を編集"]')!;

const open = (name: string) => press(row(name).querySelector<HTMLButtonElement>(".cmux-set-opener")!);

async function type(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

/** What another window or a scan changed arrives as a new view. */
async function reload(change: (next: import("../../src/lib/ipc").LauncherDirsView) => void = () => {}) {
  const next = view();
  change(next);
  mocks.dirs.view = next;
  await act(async () => root.render(<LauncherTab />));
}

async function fill(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const rules = () => detail("自動で足す");
const maxField = () => rules().querySelector<HTMLInputElement>('input[aria-label="上限 (件)"]')!;
const alertUnder = (node: Element) => {
  const next = node.nextElementSibling;
  return next?.getAttribute("role") === "alert" ? next.textContent : null;
};

function check(group: string, name: string): HTMLInputElement {
  const label = all(`[role="group"][aria-label="${group}"] label`).find((node) => node.textContent === name);
  if (!label) throw new Error(`no check ${group} / ${name}`);
  return label.querySelector("input")!;
}

describe("launch menu settings keep every operation", () => {
  it("shows and hides what the menu offers, with the vendor's mark before each service", async () => {
    for (const [group, name, id] of [
      ["AI", "Claude Code", "claude"],
      ["Web", "ChatGPT", "web-chatgpt"],
      ["Web", "ブラウザ", "web-browser"],
      ["そのほか", "端末", "shell"],
      ["そのほか", "続きから", "resume"],
    ]) {
      expect(check(group, name).checked, name).toBe(true);
      await press(check(group, name));
      expect(hidden(), name).toContain(id);
      await press(check(group, name));
      expect(hidden(), name).not.toContain(id);
    }
    for (const name of ["Claude Code", "Codex", "claude-codex", "Grok"]) {
      expect(check("AI", name).closest("label")!.querySelector("svg, img"), name).not.toBeNull();
    }
    expect(check("Web", "ChatGPT").closest("label")!.querySelector("svg")).not.toBeNull();
  });

  it("offers only the AI services that are turned on", async () => {
    expect(check("AI", "Hermes").checked).toBe(true);
    await act(async () => useSettingsStore.getState().setAgentServiceVisible("hermes", false));
    expect(() => check("AI", "Hermes")).toThrow();
    expect(check("AI", "Claude Code").checked).toBe(true);
    expect(check("AI", "Codex").checked).toBe(true);
  });

  it("keeps folders, candidates, rules and hidden folders closed to one line with their count", () => {
    expect(row("開発").textContent).toContain("3 個");
    expect(row("開発").textContent).toContain("見つからない 1 個");
    expect(row("まだ足していないフォルダ").textContent).toContain("1 個");
    expect(row("自動で足す").textContent).toContain("ルール 1 つ");
    expect(row("出さないフォルダ").textContent).toContain("1 個");
    expect(all(".cmux-set-detail")).toHaveLength(0);
    expect(all('input[type="radio"]')).toHaveLength(0);
  });

  it("renames, hides and adds to a folder group", async () => {
    await press(control(row("開発"), "開発"));
    await type(renaming(), "開発の場所");
    expect(mocks.dirs.setSectionLabel).toHaveBeenCalledWith("dev", "開発の場所");

    await press(control(row("開発"), "開発: 起動メニューに出す"));
    expect(hidden()).toContain("dev");

    await press(control(row("開発"), "フォルダを足す"));
    expect(mocks.dirs.addEntry).toHaveBeenCalledWith("dev", "/projects/picked");
  });

  it("renames, reorders, removes, keeps and hides the folders of a group", async () => {
    await open("開発");
    const inside = detail("開発");

    await press(control(inside, "ひかり一"));
    await type(renaming(), "ひかり改");
    expect(mocks.dirs.updateEntry).toHaveBeenCalledWith("e-one", "ひかり改");

    const manual = (path: string) => inside.querySelector(`[title="${path}"]`)!.closest<HTMLElement>(".cmux-set-row")!;
    await press(control(manual("/projects/hikari-one"), "下へ"));
    expect(mocks.dirs.moveEntry).toHaveBeenCalledWith("e-one", "down");
    await press(control(manual("/projects/hikari-two"), "上へ"));
    expect(mocks.dirs.moveEntry).toHaveBeenCalledWith("e-two", "up");
    await press(control(manual("/projects/hikari-two"), "一覧から外す"));
    expect(mocks.dirs.removeEntry).toHaveBeenCalledWith("e-two");

    const auto = manual("/projects/hokuto-auto");
    expect(auto.textContent).toContain("自動");
    await press(control(auto, "残す"));
    expect(mocks.dirs.pinEntry).toHaveBeenCalledWith("e-auto");
    await press(control(auto, "出さない"));
    expect(mocks.dirs.ignorePath).toHaveBeenCalledWith("/projects/hokuto-auto");
  });

  it("reports an empty folder list only after a scan", async () => {
    const name = "まだ足していないフォルダ";
    await reload(next => { next.doc.last_scan = null; });
    await open(name);
    expect(detail(name).textContent).toBe("まだ探していません");

    await reload(next => {
      next.doc.last_scan = { at: "2026-11-05T00:00:00Z", results: {}, candidates: [], more: 0 };
    });
    expect(detail(name).textContent).not.toContain("まだ探していません");
    expect(detail(name).textContent).toContain("ありません");
  });

  it("searches again, adds a found folder to a group and hides one", async () => {
    await press(control(row("まだ足していないフォルダ"), "探し直す"));
    expect(mocks.dirs.scanNow).toHaveBeenCalledTimes(1);

    await open("まだ足していないフォルダ");
    const inside = detail("まだ足していないフォルダ");
    expect(inside.textContent).toContain("前回の検索");
    await press(control(inside, "「案件」に足す"));
    expect(mocks.dirs.registerCandidate).toHaveBeenCalledWith("anken", "/projects/hokuto-new");
    await press(control(inside, "出さない"));
    expect(mocks.dirs.ignorePath).toHaveBeenCalledWith("/projects/hokuto-new");
  });

  it("changes, edits, removes and adds rules", async () => {
    await press(control(row("自動で足す"), "今すぐ探す"));
    expect(mocks.dirs.scanNow).toHaveBeenCalledTimes(1);

    await open("自動で足す");
    const inside = detail("自動で足す");
    await press(control(inside, "自動で足す"));
    expect(mocks.dirs.setRuleMode).toHaveBeenCalledWith("r1", "auto");
    await press(control(inside, "動かした場所: 有効"));
    expect(mocks.dirs.setRuleEnabled).toHaveBeenCalledWith("r1", false);
    await press(control(inside, "消す"));
    expect(mocks.dirs.deleteRule).toHaveBeenCalledWith("r1");

    await press(control(inside, "変える"));
    await press(control(inside, "保存"));
    expect(mocks.dirs.upsertRule).toHaveBeenLastCalledWith(expect.objectContaining({ id: "r1", type: "session-cwd" }));

    await press(control(detail("自動で足す"), "ルールを足す"));
    await press(control(detail("自動で足す"), "git リポジトリ"));
    await act(async () => {
      const parents = detail("自動で足す").querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(parents, "/projects");
      parents.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(control(detail("自動で足す"), "保存"));
    expect(mocks.dirs.upsertRule).toHaveBeenLastCalledWith(expect.objectContaining({ id: "", type: "git-parents", parents: ["/projects"] }));
  });

  it("keeps what is typed in a rule while its row is closed", async () => {
    await open("自動で足す");
    await press(control(rules(), "変える"));
    await fill(maxField(), "7");
    await open("自動で足す");
    await open("自動で足す");
    expect(maxField().value).toBe("7");
    await press(control(rules(), "やめる"));

    await press(control(rules(), "ルールを足す"));
    await press(control(rules(), "git リポジトリ"));
    await fill(rules().querySelector("textarea")!, "/projects/typed");
    await open("自動で足す");
    await open("自動で足す");
    expect(rules().querySelector("textarea")!.value).toBe("/projects/typed");
  });

  it("says a rule was removed elsewhere while it was being edited, and keeps what was typed", async () => {
    await open("自動で足す");
    await press(control(rules(), "変える"));
    await fill(maxField(), "7");
    await reload((next) => { next.doc.rules = []; });
    expect(rules().querySelector('[role="alert"]')!.textContent).toContain("このルールは消されました");
    expect(maxField().value).toBe("7");
    await press(control(rules(), "新しいルールとして保存"));
    expect(mocks.dirs.upsertRule).toHaveBeenLastCalledWith(expect.objectContaining({ id: "", max: 7, type: "session-cwd" }));
    expect(control(rules(), "ルールを足す").disabled).toBe(false);

    await reload();
    await press(control(rules(), "変える"));
    await reload((next) => { next.doc.rules = []; });
    await press(control(rules(), "やめる"));
    expect(rules().querySelector("form")).toBeNull();
    expect(control(rules(), "ルールを足す").disabled).toBe(false);
  });

  it("takes no change of a rule's action while saving, and writes nothing for the chosen one", async () => {
    await open("自動で足す");
    await press(control(rules(), "候補に出す"));
    expect(mocks.dirs.setRuleMode).not.toHaveBeenCalled();
    mocks.dirs.loading = true;
    await reload();
    expect(control(rules(), "候補に出す").disabled).toBe(true);
    expect(control(rules(), "自動で足す").disabled).toBe(true);
  });

  it("counts the found folders that are beyond the listed ones", async () => {
    const scanned = (next: import("../../src/lib/ipc").LauncherDirsView) =>
      next.doc.last_scan as { candidates: Record<string, unknown>[]; more: number };
    await reload((next) => {
      const scan = scanned(next);
      const sample = scan.candidates[0];
      scan.candidates = Array.from({ length: 30 }, (_, index) => ({ ...sample, path: `/projects/found-${index}` }));
      scan.more = 2;
    });
    expect(row("まだ足していないフォルダ").textContent).toContain("32 個");
    await open("まだ足していないフォルダ");
    expect(detail("まだ足していないフォルダ").querySelectorAll(".cmux-set-row")).toHaveLength(30);
    expect(detail("まだ足していないフォルダ").textContent).toContain("さらに 2 件");
    await open("まだ足していないフォルダ");

    // Every listed one has been added: the rest are still counted.
    await reload((next) => { scanned(next).candidates = []; scanned(next).more = 2; });
    expect(row("まだ足していないフォルダ").textContent).toContain("2 個");
    await open("まだ足していないフォルダ");
    expect(detail("まだ足していないフォルダ").textContent).toContain("さらに 2 件");
    expect(detail("まだ足していないフォルダ").textContent).not.toContain("ありません");
  });

  it("puts a failure right under the group, folder or rule it happened on", async () => {
    mocks.dirs.addEntry.mockRejectedValueOnce(new Error("not a directory"));
    await press(control(row("開発"), "フォルダを足す"));
    expect(alertUnder(row("開発"))).toBe("フォルダが見つかりません");
    expect(alertUnder(row("案件"))).toBeNull();
    expect(all('[role="alert"]')).toHaveLength(1);

    await open("開発");
    mocks.dirs.removeEntry.mockRejectedValueOnce(new Error("boom"));
    const folder = detail("開発").querySelector('[title="/projects/hikari-one"]')!.closest<HTMLElement>(".cmux-set-row")!;
    await press(control(folder, "一覧から外す"));
    expect(alertUnder(folder)).toBe("保存できませんでした: boom");
    expect(all('[role="alert"]')).toHaveLength(1);

    await open("自動で足す");
    mocks.dirs.deleteRule.mockRejectedValueOnce(new Error("boom"));
    const rule = control(rules(), "消す").closest<HTMLElement>(".cmux-set-row")!;
    await press(control(rule, "消す"));
    expect(alertUnder(rule)).toBe("保存できませんでした: boom");
  });

  it("says a search is already running and which button to press afterwards", async () => {
    for (const [name, button] of [["まだ足していないフォルダ", "探し直す"], ["自動で足す", "今すぐ探す"]]) {
      mocks.dirs.scanNow.mockRejectedValueOnce("scan already running");
      await press(control(row(name), button));
      expect(alertUnder(row(name))).toBe(`いま探しています。終わってから「${button}」を押してください`);
    }
  });

  it("cuts a long group name short so the next group can still be chosen", async () => {
    host.style.width = "240px";
    const long = "とても長い組の名前".repeat(8);
    await reload((next) => { next.doc.sections[0].label = long; });
    await open("まだ足していないフォルダ");
    const first = control(detail("まだ足していないフォルダ"), `「${long}」に足す`);
    const name = first.querySelector("span")!;
    expect(name.textContent).toBe(long);
    expect(name.style.maxWidth).toBe("12em");
    expect(name.style.textOverflow).toBe("ellipsis");
    await press(control(detail("まだ足していないフォルダ"), "「案件」に足す"));
    expect(mocks.dirs.registerCandidate).toHaveBeenCalledWith("anken", "/projects/hokuto-new");

    await open("自動で足す");
    await press(control(rules(), "変える"));
    const chosen = rules().querySelector<HTMLElement>('[role="group"][aria-label="登録先"] span')!;
    expect(chosen.title).toBe(long);
    expect(chosen.style.textOverflow).toBe("ellipsis");
    const destination = chosen.closest('[role="group"]')!;
    await press(control(destination, "案件"));
    expect(control(destination, "案件").getAttribute("aria-pressed")).toBe("true");
    await press(control(rules(), "保存"));
    expect(mocks.dirs.upsertRule).toHaveBeenCalledWith(expect.objectContaining({ section: "anken" }));
  });

  it("brings a hidden folder back, opens the settings file and writes the bash copy", async () => {
    await open("出さないフォルダ");
    await press(control(detail("出さないフォルダ"), "戻す"));
    expect(mocks.dirs.unignorePath).toHaveBeenCalledWith("/projects/tmp-check");

    await press(control(row("設定ファイル"), "開く"));
    expect(mocks.invoke).toHaveBeenCalledWith("reveal_in_explorer", { path: "/projects/.mycmux/launcher-dirs.json" });
    await press(control(row("設定ファイル"), "bash 用に書き出す"));
    expect(mocks.dirs.exportRoots).toHaveBeenCalledTimes(1);
  });

  it("says why something failed under the part it happened in", async () => {
    mocks.dirs.addEntry.mockRejectedValueOnce(new Error("not a directory"));
    await press(control(row("開発"), "フォルダを足す"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("フォルダが見つかりません");
  });
});
