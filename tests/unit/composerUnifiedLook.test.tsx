// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handleSocketCommand: vi.fn(),
  focusSessionSoon: vi.fn(),
  pushToast: vi.fn(),
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", async importOriginal => ({
  ...await importOriginal<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke,
}));
vi.mock("../../src/components/layout/socketCommands", () => ({ handleSocketCommand: mocks.handleSocketCommand }));
vi.mock("../../src/lib/focusController", () => ({ focusController: { focusSessionSoon: mocks.focusSessionSoon, request: vi.fn() } }));
vi.mock("../../src/stores/toastStore", () => ({ useToastStore: { getState: () => ({ pushToast: mocks.pushToast }) } }));
vi.mock("../../src/lib/skillsApi", () => ({ skillsApi: { peek: () => null, cached: async () => null } }));

import { PaneComposer } from "../../src/components/composer/PaneComposer";
import { ReplyComposer } from "../../src/components/dashboard/ReplyComposer";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import type { ComposerTargetInput } from "../../src/lib/composerSend";
import { resetSessionDraft } from "../../src/lib/inputLineDraft";
import { observeRendererInput } from "../../src/lib/rendererInputDiagnostics";
import { useComposerStore } from "../../src/stores/composerStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { sampleSeat } from "../helpers/sampleSeat";

const TIMEOUT = 10_000;
const SESSION = "unified-session";
const PLACEHOLDER = "メッセージを入力";
const read = (file: string) => {
  const path = resolve(import.meta.dirname, "../../", file);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};
const css = read("src/components/composer/composer.css");
const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
const rules = (text: string) => [...text.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .map(match => ({ selector: normalize(match[1]), body: normalize(match[2]) }));
const shared = (selector: string) => rules(css).find(rule => rule.selector === selector)?.body ?? "";

function composerCard(): DashboardCardModel {
  const tab = { id: "unified-tab", sessionId: SESSION, agentId: "codex", agentKind: "codex" as const, label: "Target", type: "terminal" as const };
  const pane = { id: "unified-pane", sessionId: SESSION, agentId: "codex", activeTabId: tab.id, tabs: [tab] };
  const workspace = { id: "unified-workspace", name: "Workspace", gridTemplateId: "1x1" as const, panes: [pane], status: "running" as const, createdAt: 0 };
  return { workspace, workspaceId: workspace.id, workspaceIndex: 0, pane, paneId: pane.id, paneIndex: 0, tab, tabIndex: 0,
    background: false, attentionCategory: null, group: "working", status: "working", lastActivityAt: 0, label: tab.label,
    agentKind: "codex", unobserved: false, neverStarted: false, telemetryHealth: "live", operationalState: "running",
    task: null, latestInstruction: null, activityText: null, checkpoint: null, noUpdateMinutes: 0 };
}

let host: HTMLDivElement;
let root: Root;

async function renderReply(card: DashboardCardModel | null = composerCard(), tab = true, tabAgentKind?: string) {
  await act(async () => root.render(
    <div className={tab ? "terminal-transcript-panel--tab" : "cmux-dashboard-view"}>
      <ReplyComposer card={card} inputRef={createRef<HTMLTextAreaElement>()} mentionTargets={card ? [card] : []}
        tabSessionId={tab ? SESSION : undefined} tabAgentKind={tabAgentKind} showSuggestions={false} />
    </div>,
  ));
}
async function renderPane(target: ComposerTargetInput = { command: "codex", agentKind: "codex" }) {
  await act(async () => root.render(<PaneComposer sessionId={SESSION} target={target} />));
}
function required<T extends Element>(selector: string): T {
  const element = host.querySelector<T>(selector);
  expect(element, selector).not.toBeNull();
  return element!;
}
function expectReplyStructure(surface: "tab" | "dashboard") {
  expect(host.querySelectorAll(".cmux-composer-shell.cmux-composer-box.cmux-dashboard-composer-row")).toHaveLength(1);
  const shell = required<HTMLElement>(".cmux-composer-shell");
  // Two rows: the text across the whole width, then the tools.
  expect([...shell.children].map(child => child.tagName)).toEqual(["TEXTAREA", "DIV"]);
  const controls = [...required(".cmux-composer-box > .cmux-composer-tools").children];
  const picker = required<HTMLInputElement>(".cmux-composer-tools > input[type=file][hidden][multiple]");
  const attach = required<HTMLButtonElement>(".cmux-composer-tools > button.cmux-dashboard-reply-attach");
  expect(controls.shift()).toBe(picker);
  expect(controls.shift()).toBe(attach);
  expect(picker.accept.split(",").sort()).toEqual(["image/gif", "image/jpeg", "image/png", "image/webp"]);
  expect(attach.type).toBe("button");
  expect(attach.getAttribute("aria-label")).toBe("画像を添付");
  // Alt+V is read only in the dashboard column.
  expect(attach.title.includes("Alt+V")).toBe(surface === "dashboard");
  expect(controls.map(child => child.tagName)).toEqual(["SPAN", "SPAN", "BUTTON"]);
  expect(controls[0].matches("span.cmux-composer-badge")).toBe(true);
  expect(controls[0].textContent).toBe("Codex");
  expect(controls[1].matches("span.cmux-composer-hint")).toBe(true);
  expect(controls[1].textContent).toBe("Shift+Enter で改行");
  const field = required<HTMLTextAreaElement>("textarea.cmux-composer-field.cmux-dashboard-composer-input");
  expect(field.placeholder).toBe("続きを書く");
  expect(field.rows).toBe(1);
  const send = required<HTMLButtonElement>("button.cmux-composer-send.cmux-dashboard-composer-send");
  expect(send.textContent).toBe("送る");
  expect(send.getAttribute("aria-label")).toBe("送信");
  expect(send.title).toBe("送信");
  expect(send.querySelector("svg")).toBeNull();
  expect(shell.nextElementSibling?.classList.contains("cmux-composer-hint") ?? false).toBe(false);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  mocks.handleSocketCommand.mockResolvedValue({ confirmed: true });
  useComposerStore.setState({ draftBySession: {}, mentionTokensBySession: {}, commandKindBySession: {}, questionGuardBySession: {},
    dashboardOptimisticMessagesBySession: {}, dashboardRetryBySession: {} });
  useLiveBriefStore.getState().reset();
  useAskQuestionStore.getState().resetForTests();
  resetSessionDraft(SESSION);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  expect(mocks.handleSocketCommand).not.toHaveBeenCalled();
  expect(mocks.focusSessionSoon).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("unified composer look", () => {
  it("U-1 shares the pane shell structure in the conversation tab", async () => {
    await renderReply();
    expectReplyStructure("tab");
    expect(host.querySelector(".cmux-dashboard-composer-target")).toBeNull();
  }, TIMEOUT);

  it("U-2 shares the same structure without repeating the current chat above the field", async () => {
    await renderReply(composerCard(), false);
    expectReplyStructure("dashboard");
    expect(host.querySelector(".cmux-dashboard-composer-target")).toBeNull();
    expect(required("textarea").getAttribute("aria-description")).toBe("送信先：Target");
  }, TIMEOUT);

  it("U-3 replaces pane visual inline styles without changing its attributes or hint", async () => {
    await renderPane();
    const composer = required<HTMLElement>(".cmux-composer-root");
    expect(composer.getAttribute("data-composer-session")).toBe(SESSION);
    expect(composer.getAttribute("data-livebrief-interactive")).toBe("true");
    const shell = required<HTMLElement>(".cmux-composer-shell");
    expect([...shell.children].map(child => child.tagName)).toEqual(["SPAN", "TEXTAREA", "BUTTON"]);
    expect(shell.children[0].className).toBe("cmux-composer-badge");
    expect(shell.children[0].textContent).toBe("Codex");
    const field = required<HTMLTextAreaElement>("textarea.cmux-composer-field");
    expect(field.placeholder).toBe(PLACEHOLDER);
    expect(field.getAttribute("aria-label")).toBe("Codex へ送るメッセージ");
    expect(required<HTMLButtonElement>("button.cmux-composer-send").textContent?.trim()).toBe("送る");
    const hint = shell.nextElementSibling as HTMLElement;
    expect(hint.classList.contains("cmux-composer-hint")).toBe(true);
    expect(hint.textContent).toBe("Shift+Enter で改行・Esc で端末へ");
    for (const element of [composer, shell, shell.children[0], field, hint]) {
      expect(element.getAttribute("style") ?? "").not.toMatch(/background|padding|font|border|box-shadow|color/);
    }
  }, TIMEOUT);

  it("puts the path of a picked image into a conversation tab's draft, as a paste does", async () => {
    vi.stubGlobal("FileReader", class {
      result = "data:image/png;base64,aW1hZ2U=";
      onload?: () => void;
      readAsDataURL() { queueMicrotask(() => this.onload?.()); }
    });
    mocks.invoke.mockImplementation(async command => command === "save_dashboard_attachment" ? "D:/saved/a.png" : null);
    await renderReply();
    const picker = required<HTMLInputElement>("input[type=file]");
    const open = vi.spyOn(picker, "click");
    await act(async () => required<HTMLButtonElement>("button.cmux-dashboard-reply-attach").click());
    expect(open).toHaveBeenCalledOnce();
    Object.defineProperty(picker, "files", { value: [new File(["image"], "shot.png", { type: "image/png" })] });
    await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
    await vi.waitFor(() => expect(useComposerStore.getState().draftBySession[SESSION]).toBe("D:/saved/a.png\n"));
    expect(useComposerStore.getState().dashboardImagesBySession[SESSION] ?? []).toEqual([]);
  }, TIMEOUT);

  it.each(["mentions", "no card", "web"] as const)("U-4 omits a misleading agent badge with %s", async scenario => {
    const card = composerCard();
    if (scenario === "mentions") {
      useComposerStore.getState().addMentionToken(SESSION, { kind: "working-all", labelSnapshot: "動いてる全員" });
    }
    if (scenario === "web") card.tab = { ...card.tab, type: "web" };
    await renderReply(scenario === "no card" ? null : card);
    expect(host.querySelector(".cmux-composer-badge")).toBeNull();
    // Absence must not pass merely because the shared shell was never rendered.
    expect(host.querySelector(".cmux-composer-shell")).not.toBeNull();
  }, TIMEOUT);

  it.each([
    { name: "Claude Code", command: "claude", agentId: "claude", agentKind: "claude" },
    { name: "Codex", command: "codex", agentId: "codex", agentKind: "codex" },
    { name: "シェル", command: "bash", agentId: undefined, agentKind: undefined },
    { name: "Grok", command: "bash", agentId: undefined, agentKind: "grok" },
    { name: "claude-codex", command: "bash", agentId: undefined, agentKind: "claude-codex" },
    { name: "Oh My Pi", command: "bash", agentId: undefined, agentKind: "omp" },
    { name: "Cursor", command: "bash", agentId: undefined, agentKind: "cursor" },
    { name: "agy", command: "agy", agentId: undefined, agentKind: undefined },
  ])("U-4 matches the pane badge for $name", async ({ name, command, agentId, agentKind }) => {
    const card = composerCard();
    card.tab = { ...card.tab, commandArgv: [command], agentId, agentKind };
    card.pane = { ...card.pane, agentId: undefined, agentKind: undefined };
    await renderReply(card);
    expect(required(".cmux-composer-badge").textContent).toBe(name);
    await renderPane({ command, args: [], agentId, agentKind });
    expect(required(".cmux-composer-badge").textContent).toBe(name);
  }, TIMEOUT);

  it.each([
    { agentId: undefined, override: "grok", expected: "Grok" },
    { agentId: undefined, override: "claude", expected: "Claude Code" },
    { agentId: "codex", override: "claude", expected: "Codex" },
  ])("U-4 uses tabAgentKind=$override while preserving resolver precedence ($expected)", async ({ agentId, override, expected }) => {
    const card = composerCard();
    card.tab = { ...card.tab, agentId, agentKind: "shell", commandArgv: ["bash"] };
    card.pane = { ...card.pane, agentId: undefined, agentKind: "codex" };
    await renderReply(card, true, override);
    expect(required(".cmux-composer-badge").textContent).toBe(expected);
    await renderPane({ command: "bash", args: [], agentId, agentKind: override });
    expect(required(".cmux-composer-badge").textContent).toBe(expected);
  }, TIMEOUT);

  it.each([
    { name: "argv", target: { command: "bash", args: ["omp"] }, expected: "Oh My Pi" },
    { name: "launch environment", target: { command: "bash", launchEnv: { MYCMUX_LAUNCH_TARGET: "cursor" } }, expected: "Cursor" },
    { name: "pane fallback", target: { command: "grok", agentKind: "grok" }, expected: "Grok" },
  ])("U-4 resolves the same $name launch metadata as the pane", async ({ name, target, expected }) => {
    const card = composerCard();
    card.tab = { ...card.tab, agentId: undefined, agentKind: undefined, commandArgv: undefined,
      lastProcess: name === "pane fallback" ? undefined : target.command,
      ...(name === "argv" ? { commandArgv: [target.command, ...target.args!] } : {}) };
    card.pane = { ...card.pane, agentId: undefined, agentKind: undefined,
      lastProcess: name === "pane fallback" ? target.command : undefined,
      launchEnv: "launchEnv" in target ? target.launchEnv : undefined,
      ...(name === "pane fallback" ? { agentKind: "grok" } : {}) };
    await renderReply(card);
    expect(required(".cmux-composer-badge").textContent).toBe(expected);
    await renderPane(target);
    expect(required(".cmux-composer-badge").textContent).toBe(expected);
  }, TIMEOUT);

  it.each(["pane", "tab", "dashboard"] as const)("U-5 ties %s focus styling only to the textarea", async surface => {
    useComposerStore.getState().setDraft(SESSION, "draft");
    if (surface === "pane") await renderPane();
    else await renderReply(composerCard(), surface === "tab");
    const field = required<HTMLTextAreaElement>("textarea");
    const shell = required<HTMLElement>(".cmux-composer-shell");
    const hint = required<HTMLElement>(".cmux-composer-hint");
    const send = required<HTMLButtonElement>(".cmux-composer-send");
    expect(send.disabled).toBe(false);
    expect(shell.classList.contains("is-focused")).toBe(false);
    expect(hint.classList.contains("is-visible")).toBe(false);
    await act(async () => field.focus());
    expect(shell.classList.contains("is-focused")).toBe(true);
    expect(hint.classList.contains("is-visible")).toBe(true);
    await act(async () => field.blur());
    expect(shell.classList.contains("is-focused")).toBe(false);
    expect(hint.classList.contains("is-visible")).toBe(false);
    await act(async () => field.focus());
    await act(async () => send.focus());
    expect(document.activeElement).toBe(send);
    expect(shell.classList.contains("is-focused")).toBe(false);
    expect(hint.classList.contains("is-visible")).toBe(false);
  }, TIMEOUT);

  it("grows the conversation field to nine lines of the chat text size", () => {
    const box = shared(".cmux-composer-box .cmux-composer-field");
    expect(box).toContain("font-size: var(--cmux-chat-text-size, var(--cmux-font-size-md));");
    expect(box).toContain("line-height: 1.6;");
    expect(box).toContain("min-height: calc(1.6em + 11px);");
    expect(box).toContain("max-height: calc(1.6em * 9 + 11px);");
    for (const file of ["src/components/dashboard/DashboardA.css", "src/components/dashboard/DashboardChatSurface.css"]) {
      expect(read(file), file).not.toMatch(/\.cmux-composer-(?:field|shell)\b/);
    }
  }, TIMEOUT);

  it("folds an unused dashboard composer to one row without trapping the keyboard", async () => {
    await renderReply(composerCard(), false);
    const composer = required<HTMLElement>(".cmux-dashboard-composer");
    const field = required<HTMLTextAreaElement>("textarea");
    expect(composer.hasAttribute("data-compact")).toBe(true);
    await act(async () => field.focus());
    expect(composer.hasAttribute("data-compact")).toBe(false);
    const hidden = rules(css).filter(rule => rule.body.includes("display: none") && rule.selector.includes("[data-compact]"));
    expect(hidden.map(rule => rule.selector)).toEqual([
      ".cmux-dashboard-composer[data-compact] .cmux-composer-box:not(:focus-within) .cmux-composer-tools > :not(.cmux-composer-send)",
    ]);
  }, TIMEOUT);

  it.each([
    { model: { name: "opus-5.6", effort: "max" }, expected: "Opus 5.6 max" },
    { model: { name: "gpt-6.2-sol", effort: "high" }, expected: "gpt-6.2-sol high" },
    { model: { name: "sonnet-5.6" }, expected: "Sonnet 5.6" },
  ])("names the model as $expected under the text", async ({ model, expected }) => {
    await renderReply({ ...composerCard(), telemetry: { model } });
    expect(required(".cmux-composer-badge").textContent).toBe(expected);
  }, TIMEOUT);

  it.each([
    { name: "a conversation that goes on", card: {}, expected: "続きを書く" },
    { name: "a conversation not yet asked anything", card: { beforeFirstInstruction: true }, expected: "頼みたいことを書く" },
    { name: "a question awaiting an answer", card: { seat: sampleSeat("needs_answer") }, expected: "ほかの答えを書く" },
  ])("asks for the right text in $name", async ({ card, expected }) => {
    await renderReply({ ...composerCard(), ...card });
    expect(required<HTMLTextAreaElement>("textarea").placeholder).toBe(expected);
  }, TIMEOUT);

  it.each(["pane", "tab", "dashboard"] as const)("reports only the %s reply field as a composer in input diagnostics", async surface => {
    useComposerStore.getState().setDraft(SESSION, "private-draft");
    if (surface === "pane") await renderPane();
    else await renderReply(composerCard(), surface === "tab");
    const input = observeRendererInput()!;
    try {
      const field = required<HTMLTextAreaElement>(".cmux-composer-shell > textarea");
      const send = required<HTMLButtonElement>(".cmux-composer-shell button.cmux-composer-send");
      await act(async () => field.focus());
      const snapshot = input.take();
      expect(snapshot?.active).toBe("composer");
      expect(JSON.stringify(snapshot)).not.toContain(SESSION);
      expect(JSON.stringify(snapshot)).not.toContain("private-draft");
      await act(async () => send.focus());
      expect(input.take()?.active).toBe("button");
    } finally { input.stop(); }
  }, TIMEOUT);

  it.each(["pane", "tab", "dashboard"] as const)("U-6 disables the empty %s send without inline opacity", async surface => {
    if (surface === "pane") await renderPane();
    else await renderReply(composerCard(), surface === "tab");
    const send = required<HTMLButtonElement>(".cmux-composer-send");
    expect(send.disabled).toBe(true);
    expect(send.style.opacity).toBe("");
  }, TIMEOUT);

  const declarations: Record<string, string> = {
    ".cmux-composer-root": "flex: 0 0 auto; display: grid; gap: 2px; padding: 4px 8px 6px; border-top: 1px solid var(--cmux-border); background: var(--cmux-bg);",
    ".cmux-composer-shell": "display: flex; align-items: flex-end; gap: 6px; padding: 4px 4px 4px 10px; border-radius: 10px; background: var(--cmux-surface); box-shadow: inset 0 0 0 1px var(--cmux-border); transition: background 120ms ease-out, box-shadow 120ms ease-out;",
    ".cmux-composer-shell.is-focused": "background: var(--cmux-surface-raised); box-shadow: inset 0 0 0 1px var(--cmux-accent);",
    ".cmux-composer-badge": "flex: 0 0 auto; align-self: center; color: var(--cmux-text-dim); font-size: var(--cmux-font-size-xs); line-height: normal; white-space: nowrap;",
    ".cmux-composer-field": "flex: 1; min-width: 0; resize: none; border: none; outline: none; background: transparent; color: var(--cmux-text); font-family: var(--cmux-font-ui); font-size: var(--cmux-font-size-sm); line-height: 20px; padding: 2px 0; min-height: 24px; max-height: 120px;",
    ".cmux-composer-send": "flex: 0 0 auto; align-self: flex-end; min-width: 64px; height: 24px; border: 1px solid var(--cmux-accent); border-radius: 7px; background: var(--cmux-accent); color: var(--cmux-on-accent); cursor: pointer; font-size: var(--cmux-font-size-sm); font-weight: 700; animation: cmux-composer-send-in 90ms ease-out;",
    ".cmux-composer-send:disabled": "border-color: var(--cmux-border); background: transparent; color: var(--cmux-text-secondary); font-weight: 400; cursor: default;",
    ".cmux-composer-hint": "display: flex; justify-content: flex-end; gap: 10px; padding: 0 8px; color: var(--cmux-text-dim); font-size: var(--cmux-font-size-xs); line-height: normal; visibility: hidden;",
    ".cmux-composer-hint.is-visible": "visibility: visible;",
  };
  it.each(Object.entries(declarations))("U-7a preserves every pane declaration in %s", (selector, expected) => {
    const body = shared(selector);
    expect(body, selector).not.toBe("");
    for (const declaration of expected.split(";").filter(value => value.trim())) expect(body).toContain(normalize(declaration) + ";");
  }, TIMEOUT);

  it("U-7b uses only defined theme tokens and the existing keyframes", () => {
    expect(css).not.toBe("");
    const global = read("src/global.css");
    for (const [, token] of css.matchAll(/var\((--cmux-[\w-]+)/g)) expect(global).toMatch(new RegExp(token + "\\s*:"));
    expect(global).toContain("@keyframes cmux-composer-send-in");
    expect(css).not.toMatch(/--cmux-[\w-]+\s*:/);
  }, TIMEOUT);

  it.each([
    "src/components/dashboard/DashboardView.css",
    "src/components/dashboard/DashboardChatSurface.css",
    "src/components/dashboard/DashboardA.css",
    "src/components/dashboard/DashboardUi.css",
    "src/components/terminal/AgentTabConversation.css",
  ])("U-7c removes old composer-specific selectors from %s", file => {
    for (const rule of rules(read(file))) {
      expect(rule.selector, file).not.toMatch(/\.cmux-dashboard-composer-(?:row|input|send)\b/);
    }
  }, TIMEOUT);

  it("lets the field shrink and drops the service badge before send can leave a 228px pane", () => {
    const pane = shared(".cmux-composer-root");
    expect(pane).toContain("grid-template-columns: minmax(0, 1fr)");
    expect(pane).toContain("container: pane-composer / inline-size");
    const compact = css.match(/@container pane-composer \(max-width: (\d+)px\)[^{]*\{\s*\.cmux-composer-root \.cmux-composer-badge\s*\{([^}]+)\}/)!;
    expect(Number(compact[1])).toBeGreaterThanOrEqual(228);
    expect(compact[2]).toContain("display: none");
  });

  it("keeps the pane composer on one row: badge, one-line field and a send no taller than the field", async () => {
    await renderPane();
    const shell = required<HTMLElement>(".cmux-composer-shell");
    expect([...shell.children].map(child => child.tagName)).toEqual(["SPAN", "TEXTAREA", "BUTTON"]);
    expect(shell.classList.contains("cmux-composer-box")).toBe(false);
    expect(required<HTMLTextAreaElement>("textarea").rows).toBe(1);
    const height = (selector: string, name: string) => Number(shared(selector).match(new RegExp("(?:^|; )" + name + ": (\\d+)px;"))?.[1]);
    expect(height(".cmux-composer-send", "height")).toBeLessThanOrEqual(height(".cmux-composer-field", "min-height"));
  }, TIMEOUT);

  it("U-7d leaves only dynamic height in pane inline styles", () => {
    const source = read("src/components/composer/PaneComposer.tsx");
    expect(source).not.toMatch(/\w+Style:\s*CSSProperties/);
    expect(source).toContain('import "./composer.css"');
    expect(source).toContain("className=");
  }, TIMEOUT);

  it("U-7e shares the label table, placeholder and sizing constants", () => {
    const common = read("src/components/composer/composerLook.ts");
    expect(common).toContain(PLACEHOLDER);
    for (const [file, prefix] of [
      ["src/components/composer/PaneComposer.tsx", "./"],
      ["src/components/dashboard/ReplyComposer.tsx", "../composer/"],
    ]) {
      const source = read(file);
      const names = source.match(new RegExp('import\\s*\\{([^}]+)\\}\\s*from\\s*"' + prefix.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&") + 'composerLook"'))?.[1] ?? "";
      expect(names).toContain(file.includes("PaneComposer") ? "COMPOSER_PLACEHOLDER" : "CONVERSATION_PLACEHOLDER");
      expect(names).toContain("COMPOSER_SEND_LABEL");
      expect(names).toContain("TARGET_LABEL");
      expect(names).toContain(file.includes("PaneComposer") ? "COMPOSER_LINE_HEIGHT" : "COMPOSER_MIN_HEIGHT");
      expect(source).toContain(file.includes("PaneComposer") ? "placeholder={COMPOSER_PLACEHOLDER}" : "placeholder={placeholder}");
    }
  }, TIMEOUT);
});
