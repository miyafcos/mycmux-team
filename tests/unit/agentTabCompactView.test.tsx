// @vitest-environment jsdom
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync, readdirSync } from "node:fs";
import { relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/components/dashboard/useTranscriptHistory", () => ({
  useTranscriptHistory: (_descriptor: unknown, reader: unknown) => reader,
}));
vi.mock("../../src/components/layout/socketCommands", () => ({ handleSocketCommand: vi.fn() }));

import { ArchiveTranscript } from "../../src/components/dashboard/ArchiveTranscript";
import { ColumnNavigation } from "../../src/components/dashboard/DashboardChatNavigation";
import { ReplyComposer } from "../../src/components/dashboard/ReplyComposer";
import type { DashboardCardModel } from "../../src/components/dashboard/dashboardModel";
import type { HistoryState, TranscriptHistoryReader } from "../../src/stores/transcriptHistoryStore";
import type { TranscriptDescriptor } from "../../src/lib/livebrief";
import { useComposerStore } from "../../src/stores/composerStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useAskQuestionStore } from "../../src/stores/askQuestionStore";

const css = readFileSync(resolve(import.meta.dirname, "../../src/components/dashboard/Conversation.css"), "utf8");
const tabCss = readFileSync(resolve(import.meta.dirname, "../../src/components/terminal/AgentTabConversation.css"), "utf8");
const globalCss = readFileSync(resolve(import.meta.dirname, "../../src/global.css"), "utf8");
const descriptor: TranscriptDescriptor = { ptySessionId: "compact-session", tabId: "compact-tab", expectedAgentKind: "codex", expectedAgentSessionId: "compact-agent" };
const diagnostics = [
  { field: "notice", code: "readerBusy", label: "記録の読み取りが混み合っています。少し待ってからもう一度お試しください" },
  { field: "error", code: "permissionDenied", label: "この会話の記録を読み取れません" },
] as const;

let root: Root, host: HTMLDivElement, state: HistoryState, reader: TranscriptHistoryReader;
let style: HTMLStyleElement | null;

function ArchiveHarness({ dashboard = false, navigation = true, hidden = false }: {
  dashboard?: boolean; navigation?: boolean; hidden?: boolean;
}) {
  const [header, setHeader] = useState<HTMLDivElement | null>(null);
  return <div className={dashboard ? "cmux-dashboard-view cmux-conversation" : "terminal-transcript-panel--tab cmux-conversation"}>
    {dashboard && navigation ? <div className="cmux-dashboard-header-navigation" ref={setHeader} hidden={hidden} /> : null}
    <ColumnNavigation.Provider value={{ header }}>
      <ArchiveTranscript descriptor={descriptor} prepared={reader} compact />
    </ColumnNavigation.Provider>
  </div>;
}

function expectNotice(diagnostic: typeof diagnostics[number]) {
  const notices = host.querySelectorAll('.cmux-conversation-notice[role="status"]');
  expect(notices).toHaveLength(1);
  const notice = notices[0];
  expect(notice.querySelector("span")?.textContent).toBe(diagnostic.label);
  expect(notice.hasAttribute("data-error")).toBe(diagnostic.field === "error");
  expect(notice.closest("[hidden], .cmux-dashboard-sr-only, .cmux-dashboard-header-navigation")).toBeNull();
  expect(notice.nextElementSibling).toBe(host.querySelector('[role="log"]'));
  const reopen = notice.querySelector("button")!;
  expect(reopen.textContent).toBe("もう一度開く");
  expect(reopen.disabled).toBe(false);
  return reopen;
}

// Delimit only at the selector's top level: attribute values and :is(...)
// can contain whitespace and commas without starting another compound.
const splitAtTopLevel = (value: string, delimiter: RegExp): string[] => {
  let depth = 0, start = 0, quote = "";
  const parts: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (character === "\\") { index++; continue; }
    if (quote) { if (character === quote) quote = ""; continue; }
    if (character === '"' || character === "'") { quote = character; continue; }
    if (character === "(" || character === "[") depth++;
    else if (character === ")" || character === "]") depth--;
    else if (depth === 0 && delimiter.test(character)) { parts.push(value.slice(start, index).trim()); start = index + 1; }
  }
  parts.push(value.slice(start).trim());
  return parts.filter(Boolean);
};

function composerCard(): DashboardCardModel {
  const tab = { id: "compact-tab", sessionId: "compact-session", agentId: "codex", agentKind: "codex" as const, label: "Target", type: "terminal" as const };
  const pane = { id: "compact-pane", sessionId: tab.sessionId, agentId: "codex", activeTabId: tab.id, tabs: [tab] };
  const workspace = { id: "compact-workspace", name: "Workspace", gridTemplateId: "1x1" as const, panes: [pane], status: "running" as const, createdAt: 0 };
  return { workspace, workspaceId: workspace.id, workspaceIndex: 0, pane, paneId: pane.id, paneIndex: 0, tab, tabIndex: 0,
    background: false, attentionCategory: null, group: "working", status: "working", lastActivityAt: 0, label: tab.label,
    agentKind: "codex", unobserved: false, neverStarted: false, telemetryHealth: "live", operationalState: "running",
    task: null, latestInstruction: null, activityText: null, checkpoint: null, noUpdateMinutes: 0 };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  state = { descriptor, status: "ready", readerId: "compact-reader", sourceGeneration: "g", items: [{
    occurrenceId: "codex:compact-agent:g:0:0", sourceStart: "0", sourceEnd: "10", slot: 0, kind: "user",
    timestamp: null, text: "Recorded message", bodyRef: null, callId: null, tool: null, target: null, aliases: [],
  }], pages: [], olderCursor: "older", newerCursor: "tail", continuation: null, reachedStart: false, reachedFence: true,
    loading: null, following: true, newTail: false, error: null, notice: null, version: 0 };
  reader = { getSnapshot: () => state, subscribe: () => () => {}, get snapshot() { return state; }, visible: true, full: () => false,
    setBeforeMutation: vi.fn(), setVisible: vi.fn(), setDashboardColumn: vi.fn(), setDrawnRows: vi.fn(), setSelection: vi.fn(), setAnchor: vi.fn(), setFollowing: vi.fn(),
    cancelSearch: vi.fn(), reopen: vi.fn(), load: vi.fn(), latest: vi.fn(), first: vi.fn(),
  } as unknown as TranscriptHistoryReader;
  useComposerStore.setState({ draftBySession: {}, mentionTokensBySession: {}, commandKindBySession: {}, questionGuardBySession: {},
    dashboardOptimisticMessagesBySession: {}, dashboardRetryBySession: {} });
  useLiveBriefStore.getState().reset();
  useAskQuestionStore.getState().resetForTests();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); style = null;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove(); style?.remove(); window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

describe("compact conversation tab boundaries", () => {
  it.each(diagnostics)("A-1 shows the tab $field above the log with a way to reopen the record", async diagnostic => {
    state = { ...state, [diagnostic.field]: diagnostic.code };
    await act(async () => root.render(<ArchiveHarness />));
    expect(host.querySelector(".cmux-archive-actions")).toBeNull();
    const reopen = expectNotice(diagnostic);
    await act(async () => reopen.click());
    expect(reader.reopen).toHaveBeenCalledTimes(1);
  });

  it.each(diagnostics)("A-2 keeps the dashboard $field above the log with a navigation portal", async diagnostic => {
    state = { ...state, [diagnostic.field]: diagnostic.code };
    await act(async () => root.render(<ArchiveHarness dashboard />));
    expect(host.querySelector(".cmux-dashboard-header-navigation .cmux-archive-actions")).not.toBeNull();
    expectNotice(diagnostic);
  });

  it("keeps diagnostics readable before and after the dashboard navigation target mounts", async () => {
    state = { ...state, notice: "readerBusy", error: "permissionDenied" };
    await act(async () => root.render(<ArchiveHarness dashboard navigation={false} />));
    const reopen = expectNotice(diagnostics[1]);
    expect(host.querySelector(".cmux-archive-actions")).toBeNull();
    await act(async () => root.render(<ArchiveHarness dashboard />));
    expect(host.querySelector(".cmux-dashboard-header-navigation .cmux-archive-actions")).not.toBeNull();
    expect(expectNotice(diagnostics[1])).toBe(reopen);
  });

  it("keeps the error separate from the header actions and floating jumps", async () => {
    state = { ...state, notice: "readerBusy", error: "permissionDenied", following: false };
    await act(async () => root.render(<ArchiveHarness dashboard />));
    const labels = (selector: string) => [...host.querySelectorAll(selector)].map(child => child.getAttribute("aria-label"));
    expect(labels(".cmux-dashboard-header-navigation .cmux-archive-actions > *")).toEqual(["最初へ", "前の指示へ", "次の指示へ"]);
    expect(labels(".cmux-dashboard-chat-latest button")).toEqual(["前の指示へ", "次の指示へ", "最新へ"]);
    expectNotice(diagnostics[1]);
    expect(host.textContent).not.toContain(diagnostics[0].label);
  });

  it("A-4 collapses the empty tab note and omits the redundant dashboard target", async () => {
    const card = composerCard();
    const inputRef = createRef<HTMLTextAreaElement>();
    await act(async () => root.render(<div className="terminal-transcript-panel--tab"><ReplyComposer card={card} inputRef={inputRef} mentionTargets={[card]} tabSessionId={card.tab.sessionId} showSuggestions={false} /></div>));
    const note = host.querySelector<HTMLElement>(".cmux-dashboard-composer-note");
    expect(note).not.toBeNull();
    {
      expect(note!.childNodes).toHaveLength(0);
      expect(note!.getAttribute("role")).toBeNull();
      // jsdom cannot measure geometry. Apply just the real :empty rule to
      // verify it removes this retained slot (including grid gap) from layout.
      style = document.createElement("style");
      style.textContent = tabCss.match(/\.terminal-transcript-panel--tab \.cmux-dashboard-composer-note:empty\s*\{[^}]*\}/)?.[0] ?? "";
      document.head.append(style);
      expect(getComputedStyle(note!).display).toBe("none");
    }
    await act(async () => root.render(<div className="cmux-dashboard-view"><ReplyComposer card={card} inputRef={inputRef} mentionTargets={[card]} showSuggestions={false} /></div>));
    expect(host.querySelector(".cmux-dashboard-composer-note")).toBeNull();
    expect(host.querySelector(".cmux-dashboard-composer-target")).toBeNull();
    expect(host.querySelector("textarea")?.getAttribute("aria-description")).toBe("送信先：Target");
  });

  it("A-5 scopes the shared conversation and the surrounding tab styles independently", () => {
    const scopes = [
      { sheet: css, prefix: /^\.cmux-conversation(?=$|[\s.:>])/ },
      { sheet: tabCss, prefix: /^(?:\.terminal-transcript-panel--tab\b|\.agent-tab-conversation-fallback\b|\[data-agent-tab-surface\])/ },
    ];
    let checked = 0;
    for (const { sheet, prefix } of scopes) {
      const clean = sheet.replace(/\/\*[\s\S]*?\*\//g, "");
      const stack: string[] = [];
      for (const match of clean.matchAll(/([^{}]*)([{}])/g)) {
        if (match[2] === "}") { stack.pop(); continue; }
        const prelude = match[1].trim();
        if (!prelude.startsWith("@") && !stack.some(parent => parent.startsWith("@keyframes"))) {
          for (const selector of splitAtTopLevel(prelude, /,/)) {
            expect(selector, "Unscoped conversation CSS").toMatch(prefix);
            checked++;
          }
        }
        stack.push(prelude);
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect(tabCss).not.toContain(".cmux-archive-row");
  });
});

describe("tab archive diagnostic visibility and announcements", () => {
  it.each(diagnostics)("N-1 keeps the $field status visible while the navigation target is hidden", async diagnostic => {
    state = { ...state, [diagnostic.field]: diagnostic.code };
    await act(async () => root.render(<ArchiveHarness dashboard hidden />));
    expect(host.querySelector(".cmux-dashboard-header-navigation[hidden] .cmux-archive-actions")).not.toBeNull();
    expectNotice(diagnostic);
  }, 10000);

  it("N-2 preserves the log and the single live error while hiding and showing navigation", async () => {
    state = { ...state, notice: "readerBusy", error: "permissionDenied" };
    await act(async () => root.render(<ArchiveHarness dashboard />));
    const transcript = host.querySelector("[data-archive-view]");
    const log = host.querySelector("[role=log]");
    const notice = host.querySelector(".cmux-conversation-notice");
    for (const hidden of [true, false]) {
      await act(async () => root.render(<ArchiveHarness dashboard hidden={hidden} />));
      expect(host.querySelector("[data-archive-view]")).toBe(transcript);
      expect(host.querySelector("[role=log]")).toBe(log);
      expect(host.querySelector(".cmux-conversation-notice")).toBe(notice);
      expectNotice(diagnostics[1]);
    }
  }, 10000);

  it.each([true, false])("N-3 announces only the visible diagnostic once with diagnostics=%s", async populated => {
    if (populated) state = { ...state, notice: "readerBusy", error: "permissionDenied" };
    await act(async () => root.render(<ArchiveHarness />));
    const messages = [...host.querySelectorAll('[data-archive-view] [role="status"]')].map(row => row.textContent);
    // The separate live region for new replies stays silent while following.
    expect(messages).toEqual(populated ? [`${diagnostics[1].label}もう一度開く`, ""] : [""]);
    expect(host.querySelector("[data-archive-live]")).toBeNull();
    expect(host.querySelectorAll(".cmux-conversation-notice")).toHaveLength(populated ? 1 : 0);
  }, 10000);

  it.each([
    { scenario: "hidden navigation", props: { hidden: true } },
    { scenario: "missing navigation target", props: { navigation: false } },
    { scenario: "visible navigation", props: {} },
  ])("N-4 announces the remaining notice once after switching to a dashboard with $scenario", async ({ props }) => {
    state = { ...state, notice: "readerBusy", error: "permissionDenied" };
    await act(async () => root.render(<ArchiveHarness />));
    expectNotice(diagnostics[1]);
    state = { ...state, error: null };
    await act(async () => root.render(<ArchiveHarness dashboard {...props} />));
    expectNotice(diagnostics[0]);
    expect(host.textContent).not.toContain(diagnostics[1].label);
    expect(host.querySelector("[data-archive-live]")).toBeNull();
  }, 10000);
});

describe("tab archive row geometry and keyboard focus CSS", () => {
  it("keeps the file list outside the jump buttons while reading earlier replies", () => {
    const away = '.cmux-conversation .cmux-archive-transcript:has(> .cmux-dashboard-chat-latest[data-following="false"])';
    const rule = css.split(away)[1]?.split("}")[0];
    expect(rule).toContain("padding-bottom: 44px;");
  });

  it("C1a-B14 preserves the user's bubble in forced colors with a system border", () => {
    const forced = css.match(/@media\s*\(forced-colors:\s*active\)\s*\{([\s\S]*?)\n\}/)?.[1];
    expect(forced).toBeDefined();
    expect(forced).toMatch(/\.cmux-conversation \.cmux-dashboard-msg\.is-user\s*\{[^}]*border:\s*1px solid CanvasText;/);
    expect(forced).not.toContain("forced-color-adjust: none");
  });

  it("C1a-B18 keeps questions, boundaries and reports inside the lane at normal and narrow widths", () => {
    expect(css).toContain(".cmux-conversation .cmux-asked ol { margin: .3em 0 0; padding-left: 1.7em;");
    expect(css).toContain(".cmux-conversation .cmux-conversation-mark { padding: 8px 0;");
    const steps = ".cmux-conversation .cmux-archive-row[data-step] > .cmux-dashboard-msg.is-agent";
    expect(css).toContain(steps + " { padding-left: 24px;");
    const narrow = css.split("@container conversation (max-width: 260px)")[1]?.split("@media")[0];
    expect(narrow).toContain(steps + " { padding-left: 10px; }");
    expect(narrow).toContain(".cmux-conversation .cmux-dashboard-msg.is-user { max-width: 100%; }");
  });

  it("C1a-B21 leaves room for the keyboard focus ring around floating navigation buttons", () => {
    const jumps = css.match(/\.cmux-conversation \.cmux-dashboard-chat-latest\s*\{([^}]*)\}/)?.[1];
    expect(jumps).toContain("position: absolute;");
    expect(jumps).toContain("bottom: 10px;");
    expect(jumps).toContain("gap: 6px;");
    expect(jumps).not.toMatch(/overflow[^:]*:\s*(hidden|clip)/);
    expect(globalCss).toMatch(/button:focus-visible,[^{}]*\{[^}]*outline:\s*2px solid var\(--cmux-accent\) !important;[^}]*outline-offset:\s*1px !important;/);
    expect(css).not.toMatch(/\.cmux-dashboard-chat-latest[^{]*\{[^}]*outline:\s*none/);
  });

  it("keeps both transcripts on a 68-character reading lane with monospace code", () => {
    expect(css).toContain("--cmux-read-font-size: var(--cmux-chat-text-size, calc(var(--cmux-font-size-md) * 1.1));");
    expect(css).toContain("--cmux-chat-lane: calc(68 * var(--cmux-read-font-size));");
    const page = css.match(/\.cmux-conversation \.cmux-archive-log,\s*\.cmux-conversation \.cmux-dashboard-chat\s*\{([^}]*)\}/)?.[1];
    expect(page).toContain("font-family: var(--cmux-font-read);");
    expect(page).toContain("font-size: var(--cmux-read-font-size);");
    expect(css).toMatch(/\.cmux-conversation \.cmux-dashboard-markdown-inline-code\s*\{[^}]*font-family: var\(--cmux-font-mono\);/);
    expect(css).toMatch(/\.cmux-conversation \.cmux-dashboard-markdown-code\s*\{[^}]*font-family: var\(--cmux-font-mono\);/);
  });

  it("S-1 keeps the spacing inside measured rows regardless of the previous kind", () => {
    const page = css.match(/\.cmux-conversation \.cmux-archive-log,\s*\.cmux-conversation \.cmux-dashboard-chat\s*\{([^}]*)\}/)?.[1];
    expect(page).toContain("gap: 0;");
    const row = css.match(/\.cmux-conversation \.cmux-archive-row,[^{]*\{([^}]*)\}/)?.[1];
    expect(row).toContain("box-sizing: border-box;");
    expect(row).toContain("max-width: var(--cmux-chat-lane);");
    expect(row).toContain("padding: 0 0 10px;");
    expect(css).toContain('.cmux-conversation .cmux-archive-row[data-kind="user"] { padding-top: 14px; }');
    expect(css).toContain('.cmux-conversation .cmux-archive-row[data-step] { padding-bottom: 5px; }');
    expect(css).toContain('.cmux-conversation .cmux-archive-row[data-step="last"] { padding-bottom: 12px; }');
    expect(css).not.toContain("data-prev-kind");
  });

  it("S-3 distinguishes the active search result and jump target without changing row height", () => {
    expect(css).toContain('.cmux-conversation .cmux-archive-row[data-transcript-search-match="true"] { border-radius: 8px; background: color-mix(in srgb, var(--cmux-accent) 8%, transparent); }');
    const active = css.match(/\.cmux-conversation \.cmux-archive-row\.cmux-archive-search-active,\s*\.cmux-conversation \.cmux-archive-row\[data-transcript-jump-active="true"\],[^{]*\{([^}]*)\}/)?.[1];
    expect(active).toContain("background: color-mix(in srgb, var(--cmux-accent) 17%, transparent);");
    expect(active).toContain("box-shadow: 0 0 0 5px color-mix(in srgb, var(--cmux-accent) 17%, transparent);");
    expect(active).not.toMatch(/(?:margin|padding|border(?:-width)?):/);
  });

  it("S-2 forbids vertical outer margins on archive rows across every source CSS file", () => {
    const source = resolve(import.meta.dirname, "../../src");
    const cssFiles = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
      const path = resolve(directory, entry.name);
      return entry.isDirectory() ? cssFiles(path) : entry.isFile() && entry.name.endsWith(".css") ? [path] : [];
    });
    const checkedFiles: string[] = [], violations: string[] = [];
    let checkedRules = 0;
    for (const path of cssFiles(source).sort()) {
      const content = readFileSync(path, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
      if (!/\.(?:cmux-archive-row|cmux-conversation-tail)\b/.test(content)) continue;
      const name = relative(source, path).replaceAll("\\", "/");
      checkedFiles.push(name);
      for (const rule of content.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        for (const selector of splitAtTopLevel(rule[1], /,/)) {
          const compounds = splitAtTopLevel(selector, /[\s>+~]/);
          if (!/\.(?:cmux-archive-row|cmux-conversation-tail)\b/.test(compounds[compounds.length - 1] ?? "")) continue;
          checkedRules++;
          for (const declaration of rule[2].matchAll(/(?:^|;)\s*(margin(?:-top|-bottom|-block(?:-start|-end)?)?)\s*:/gi)) {
            violations.push(`${name}: ${selector}: ${declaration[1]}`);
          }
        }
      }
    }
    expect(checkedFiles).toEqual(expect.arrayContaining([
      "components/dashboard/Conversation.css", "global.css", "components/dashboard/AttachmentImages.css",
    ]));
    expect(checkedRules).toBeGreaterThan(10);
    expect(violations).toEqual([]);
  });

  it("R-1 draws the view switch focus ring inward while retaining its clipped container", () => {
    expect(globalCss).toMatch(/\.pane-agent-content-switch\s*\{[^}]*overflow:\s*hidden;/);
    // The global keyboard ring would otherwise be clipped at the edge of the switch.
    expect(globalCss).toContain("outline-offset: 1px !important;");
    const rule = globalCss.match(/\.pane-agent-content-switch > button:focus-visible\s*\{([^}]*)\}/)?.[1];
    expect(rule).toContain("outline: 2px solid var(--cmux-accent);");
    expect(rule).toContain("outline-offset: -2px !important;");
  });
});

describe("C1a-B20 measured row spacing", () => {
  it("keeps the same row offset through repeated measurements of differently padded rows", async () => {
    const heights = [75, 96, 75, 96, 75, 96];
    state = { ...state, following: false, items: heights.map((_, index) => ({
      ...state.items[0], occurrenceId: `measured:${index}`, sourceStart: String(index * 10),
      sourceEnd: String(index * 10 + 10), kind: index % 2 ? "user" as const : "assistant" as const,
    })) };
    const observers: Array<{ targets: Element[]; callback: ResizeObserverCallback; active: boolean }> = [];
    vi.stubGlobal("ResizeObserver", class {
      record: typeof observers[number];
      constructor(callback: ResizeObserverCallback) { this.record = { targets: [], callback, active: true }; observers.push(this.record); }
      observe(target: Element) { this.record.targets.push(target); }
      disconnect() { this.record.active = false; }
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function(this: HTMLElement) {
      const log = this.closest<HTMLElement>("[role=log]");
      const index = state.items.findIndex(item => item.occurrenceId === this.dataset.archiveRow);
      const height = index >= 0 ? heights[index] : 150;
      const top = index >= 0 ? heights.slice(0, index).reduce((sum, value) => sum + value, 0) - (log?.scrollTop ?? 0) : 0;
      return { x: 0, y: top, top, left: 0, right: 720, bottom: top + height, width: 720, height, toJSON: () => ({}) };
    });
    await act(async () => root.render(<ArchiveHarness />));
    const log = host.querySelector<HTMLElement>("[role=log]")!;
    Object.defineProperties(log, { scrollHeight: { configurable: true, value: 1000 }, clientHeight: { configurable: true, value: 150 } });
    const measure = () => observers.filter(observer => observer.active).forEach(observer => observer.callback(
      observer.targets.filter(target => target.isConnected).map(target => ({ target } as ResizeObserverEntry)), {} as ResizeObserver));
    await act(async () => measure());
    await act(async () => { log.scrollTop = 120; log.dispatchEvent(new Event("scroll", { bubbles: true })); });
    const row = host.querySelector<HTMLElement>('[data-archive-row="measured:1"]')!;
    const offset = row.getBoundingClientRect().top;
    for (let pass = 1; pass <= 6; pass++) {
      await act(async () => { heights[0] += 5; measure(); });
      expect(log.scrollTop).toBe(120 + pass * 5);
      expect(row.getBoundingClientRect().top).toBe(offset);
    }
  });
});
