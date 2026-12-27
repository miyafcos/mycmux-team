// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeSkillsStatus, SkillState, ClaudeSkillsInstallResult } from "../../src/lib/claudeSkillsApi";
const api = vi.hoisted(() => ({ claudeSkillsStatus: vi.fn(), claudeSkillsInstall: vi.fn(), open: vi.fn(), listen: vi.fn() }));
vi.mock("../../src/lib/claudeSkillsApi", () => api);
vi.mock("@tauri-apps/api/event", () => ({ listen: api.listen }));
vi.mock("@tauri-apps/plugin-shell", () => ({ open: api.open }));
import { ClaudeSkillsSection } from "../../src/components/settings/tabs/ClaudeSkillsSection";
let container: HTMLDivElement;
let root: Root;
const names = ["session-dispatch", "mycmux-bridge", "oracmux", "mycmux-collab"];
function status(states: SkillState[] = ["latest", "latest", "latest"]): ClaudeSkillsStatus {
  return {
    pack_version: "1.0.0", home: "C:/Users/example",
    skills: names.map((name, index) => ({ name, state: states[index] ?? "latest", installed_version: null })),
    cli: { state: "latest" },
    prereq: { claude: { found: true, detail: "claude.cmd" }, python: { found: true, detail: "Python 3.12.0" } },
  };
}
const emptyResult = { installed: [], skipped: [], backups: [], errors: [] };
beforeEach(() => {
  vi.resetAllMocks();
  api.claudeSkillsStatus.mockResolvedValue(status());
  api.claudeSkillsInstall.mockResolvedValue(emptyResult);
  api.open.mockResolvedValue(undefined);
  api.listen.mockResolvedValue(() => {});
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
async function render(value?: ClaudeSkillsStatus) {
  if (value) api.claudeSkillsStatus.mockResolvedValue(value);
  await act(async () => { root.render(<ClaudeSkillsSection />); });
}
function remount() {
  act(() => root.unmount());
  root = createRoot(container);
}
const hasRow = (name: string) => [...container.querySelectorAll(".cmux-set-name")].some((node) => node.textContent === name);
function row(name: string): HTMLElement {
  const found = [...container.querySelectorAll(".cmux-set-name")].find((node) => node.textContent === name);
  expect(found, `row ${name}`).toBeDefined();
  return found!.closest<HTMLElement>(".cmux-set-row")!;
}
function button(label: string, scope: ParentNode = container) {
  return [...scope.querySelectorAll("button")].find((element) => element.textContent?.replace(/[▲▼]$/, "") === label);
}
async function click(label: string, scope: ParentNode = container) {
  expect(button(label, scope), label).toBeDefined();
  await act(async () => { button(label, scope)!.click(); });
}
describe("Claude Code skills settings", () => {
  it("shows the bundled mycmux-collab description and installs it when selected", async () => {
    await render(status(["latest", "latest", "latest", "not-installed"]));
    expect(row("mycmux-collab").textContent).toContain("Codex・Gemini・Grok と組んで進める");
    expect(row("mycmux-collab").textContent).toContain("入っていない");
    await click("入れる", row("mycmux-collab"));
    expect(api.claudeSkillsInstall).toHaveBeenCalledWith(["mycmux-collab"], false, false);
  });
  it.each([
    ["not-installed", "入っていない", "入れる"],
    ["latest", "最新", null],
    ["outdated", "更新がある", "更新する"],
    ["locally-modified", "自分で変えてある", "新しい物に替える"],
  ] as const)("renders %s and only its action", async (state, label, action) => {
    await render(status([state, "latest", "latest", "latest"]));
    expect(row("session-dispatch").textContent).toContain(label);
    for (const candidate of ["入れる", "更新する", "新しい物に替える"]) {
      expect(Boolean(button(candidate, row("session-dispatch")))).toBe(candidate === action);
      expect(button(candidate, row("oracmux"))).toBeUndefined();
    }
    expect(api.claudeSkillsStatus).toHaveBeenCalledTimes(1);
    expect(api.claudeSkillsInstall).not.toHaveBeenCalled();
  });
  it("installs or updates only the skill whose button was pressed, with force=false", async () => {
    await render(status(["not-installed", "not-installed", "outdated", "outdated"]));
    await click("入れる", row("mycmux-bridge"));
    expect(api.claudeSkillsInstall).toHaveBeenLastCalledWith(["mycmux-bridge"], false, false);
    await click("更新する", row("mycmux-collab"));
    expect(api.claudeSkillsInstall).toHaveBeenLastCalledWith(["mycmux-collab"], false, false);
    expect(api.claudeSkillsInstall).toHaveBeenCalledTimes(2);
  });
  it("offers to update everything only when two or more things have an update", async () => {
    await render(status(["outdated", "latest", "latest", "latest"]));
    expect(hasRow("まとめて更新する")).toBe(false);
    remount();
    await render(status(["outdated", "not-installed", "outdated", "locally-modified"]));
    await click("更新する", row("まとめて更新する"));
    expect(api.claudeSkillsInstall).toHaveBeenCalledWith([names[0], names[2]], false, false);
  });
  it("counts the shared tool among the things with an update", async () => {
    const value = status(["outdated", "latest", "latest", "latest"]);
    value.cli.state = "outdated";
    await render(value);
    await click("更新する", row("まとめて更新する"));
    expect(api.claudeSkillsInstall).toHaveBeenCalledWith([names[0]], false, true);
    // The same one skill on its own row leaves the shared tool out.
    await click("更新する", row(names[0]));
    expect(api.claudeSkillsInstall).toHaveBeenLastCalledWith([names[0]], false, false);
  });
  it("requires inline confirmation for one skill, supports cancel, and passes force=true", async () => {
    await render(status(["locally-modified", "locally-modified", "latest", "latest"]));
    await click("新しい物に替える", row("mycmux-bridge"));
    expect(container.textContent).toContain("今の物は、名前を変えて残す");
    expect(api.claudeSkillsInstall).not.toHaveBeenCalled();
    await click("やめる");
    expect(button("替える")).toBeUndefined();
    await click("新しい物に替える", row("mycmux-bridge"));
    await click("替える");
    expect(api.claudeSkillsInstall).toHaveBeenCalledWith(["mycmux-bridge"], true, false);
    expect(button("替える")).toBeUndefined();
  });
  it.each([["not-installed", "入れる"], ["outdated", "更新する"]] as const)("can repair just the shared tool when %s", async (state, action) => {
    const value = status(); value.cli.state = state;
    await render(value);
    await click(action, row("共通のツール"));
    expect(api.claudeSkillsInstall).toHaveBeenCalledWith([], false, true);
  });
  it.each([
    ["updated", "起動時に共通のツールを同梱の最新版に更新しました。旧版の控えは cli.py.bak-stamp という名前で残しました。"],
    ["locally-modified", "起動時に共通のツールの版を特定できませんでした。手元で変更した可能性があるため、上書きしませんでした。"],
    ["unmanaged", "起動時はスキルの導入記録を確認できなかったため、共通のツールを更新しませんでした。"],
    ["not-installed", "起動時は共通のツールが入っていなかったため、自動更新を見送りました。今も一覧で「入っていない」なら「入れる」を押してください。"],
    ["error", "起動時に共通のツールの自動更新を完了できませんでした（backup failed）。"],
  ] as const)("shows the startup CLI result when %s without initiating an install", async (state, message) => {
    const value = status();
    value.cli.startup_update = { state, message, backup: state === "updated" ? "cli.py.bak-stamp" : null };
    await render(value);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(message);
    expect(api.claudeSkillsInstall).not.toHaveBeenCalled();
  });
  it("shows Claude Code and Python only when they are missing, with a way to get them", async () => {
    await render();
    expect(hasRow("Claude Code")).toBe(false);
    expect(hasRow("Python")).toBe(false);
    remount();
    const value = status();
    value.prereq.claude = { found: false, detail: "missing claude" };
    value.prereq.python = { found: false, detail: "Python 3.9.0" };
    await render(value);
    expect(row("Claude Code").textContent).toContain("見つからない");
    expect(row("Python").textContent).toContain("スキルを動かすのに必要 (3.10 以上)");
    await click("入れ方を開く", row("Python"));
    expect(api.open).toHaveBeenLastCalledWith("https://www.python.org/downloads/");
    await click("入れ方を開く", row("Claude Code"));
    expect(api.open).toHaveBeenLastCalledWith("https://docs.claude.com/en/docs/claude-code/setup");
    expect(button("入れ方を開く", row("Claude Code"))!.title).toBe("npm install -g @anthropic-ai/claude-code");
  });
  it("disables actions during install, then shows counts and backup names under the row and refreshes", async () => {
    let finish!: (value: ClaudeSkillsInstallResult) => void;
    api.claudeSkillsInstall.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await render(status(["not-installed", "latest", "latest"]));
    await click("入れる");
    expect(button("入れる")?.disabled).toBe(true);
    expect(container.textContent).toContain("入れています…");
    api.claudeSkillsStatus.mockResolvedValue(status());
    await act(async () => { finish({ installed: [names[0]], skipped: ["agent CLI"], backups: ["C:\\skills\\old.bak-stamp"], errors: [] }); });
    const report = row("session-dispatch").nextElementSibling!;
    expect(report.textContent).toContain("入れた・更新した 1 件 / 変更なし 1 件 / エラー 0 件");
    expect(report.textContent).toContain("退避: old.bak-stamp");
    expect(button("入れる")).toBeUndefined();
    expect(api.claudeSkillsStatus).toHaveBeenCalledTimes(2);
  });
  it.each([["not-installed", "入れる"], ["outdated", "更新する"]] as const)(
    "shows the test profile refusal for %s skills", async (state, label) => {
      await render(status([state, "latest", "latest", "latest"]));
      api.claudeSkillsInstall.mockRejectedValueOnce("試用版では変えられません");
      await click(label, row(names[0]));
      expect(api.claudeSkillsInstall).toHaveBeenCalledExactlyOnceWith([names[0]], false, false);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("試用版では変えられません");
    },
  );
  it("renders preflight errors inside the card", async () => {
    api.claudeSkillsInstall.mockResolvedValue({ ...emptyResult, errors: ["oracmux: local changes"] });
    await render(status(["not-installed", "latest", "latest"]));
    await click("入れる");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("oracmux: local changes");
  });
  it("shows a rejected status request and can retry", async () => {
    api.claudeSkillsStatus.mockRejectedValueOnce("status unavailable");
    await render();
    expect(container.textContent).toContain("status unavailable");
    await click("再確認");
    expect(container.textContent).toContain("session-dispatch");
  });
  it("keeps the guide open to use when the status cannot be read", async () => {
    api.claudeSkillsStatus.mockRejectedValue("status unavailable");
    await render();
    await click("開く", row("使い方"));
    expect(api.open).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("status unavailable");
    expect(row("使い方").nextElementSibling).toBeNull();
    expect(container.textContent).not.toContain("確認中");
  });
  it("says a page did not open under its own row, offers it again and forgets it on the next action", async () => {
    const value = status();
    value.prereq.python = { found: false, detail: "missing" };
    api.open.mockRejectedValueOnce("no browser").mockRejectedValueOnce("still none");
    await render(value);
    await click("入れ方を開く", row("Python"));
    expect(row("Python").nextElementSibling?.textContent).toContain("no browser");
    await click("もう一度開く");
    expect(api.open).toHaveBeenLastCalledWith("https://www.python.org/downloads/");
    expect(row("Python").nextElementSibling?.textContent).toContain("still none");
    await click("開く", row("使い方"));
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
  it("reads the status again when another window has installed or updated", async () => {
    let changed!: () => void;
    const stop = vi.fn();
    api.listen.mockImplementation(async (_name: string, handler: () => void) => { changed = handler; return stop; });
    await render(status(["outdated", "outdated", "latest", "latest"]));
    expect(api.listen).toHaveBeenCalledWith("claude-skills://changed", expect.any(Function));
    expect(hasRow("まとめて更新する")).toBe(true);
    api.claudeSkillsStatus.mockResolvedValue(status(["latest", "outdated", "latest", "latest"]));
    await act(async () => { changed(); });
    expect(row(names[0]).textContent).toContain("最新");
    expect(hasRow("まとめて更新する")).toBe(false);
    await act(async () => root.unmount());
    expect(stop).toHaveBeenCalledTimes(1);
    root = createRoot(container);
  });
  it("opens the exact README through the existing external shell API", async () => {
    await render();
    await click("開く", row("使い方"));
    expect(api.open).toHaveBeenCalledWith("https://github.com/miyafcos/mycmux-team/blob/master/skills/claude/README.md");
  });
});
