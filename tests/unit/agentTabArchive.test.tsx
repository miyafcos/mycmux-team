// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../../src/components/dashboard/useTranscriptHistory", () => ({
  useTranscriptHistory: (_descriptor: unknown, reader: unknown) => reader,
}));
import { ArchiveTranscript } from "../../src/components/dashboard/ArchiveTranscript";
import { ColumnNavigation } from "../../src/components/dashboard/DashboardChatNavigation";
import { ConversationTail } from "../../src/components/dashboard/ConversationTail";
import { useComposerStore } from "../../src/stores/composerStore";
import { descriptorKey, type HistoryState, type TranscriptHistoryReader } from "../../src/stores/transcriptHistoryStore";
import type { ArchiveItem, TranscriptDescriptor } from "../../src/lib/livebrief";
import { matchesTranscriptQuery } from "../../src/stores/transcriptSearchStore";

const descriptor: TranscriptDescriptor = { ptySessionId: "tab-archive", tabId: "tab", expectedAgentKind: "claude", expectedAgentSessionId: "agent" };
const item = (index: number, kind: ArchiveItem["kind"], extra: Partial<ArchiveItem> = {}): ArchiveItem => ({
  occurrenceId: `claude:agent:g:${index * 10}:0`, sourceStart: String(index * 10), sourceEnd: String(index * 10 + 10),
  slot: 0, kind, timestamp: null, text: `${kind} ${index}`, bodyRef: null, callId: null, tool: null, target: null, aliases: [], ...extra,
});
let root: Root, host: HTMLDivElement, state: HistoryState, beforeMutation: (() => void) | null;
let listeners: Set<() => void>, reader: TranscriptHistoryReader;
function update(patch: Partial<HistoryState>) {
  beforeMutation?.(); state = { ...state, ...patch }; listeners.forEach(listener => listener());
}
function tools() {
  return [item(0, "user"), item(1, "assistant"), ...Array.from({ length: 3 }, (_, index) => [
    item(2 + index * 2, "toolCall", { tool: "exec", target: index ? "cargo test --lib" : "cargo test", text: `command ${index}`, callId: `call-${index}` }),
    item(3 + index * 2, "toolResult", { text: `output ${index}`, callId: `call-${index}`, bodyRef: index === 1 ? "body-ref" : null, failed: true }),
  ]).flat(), item(8, "assistant")];
}
async function render({ tab = true, ...patch }: Partial<Parameters<typeof ArchiveTranscript>[0]> & { tab?: boolean } = {}) {
  const surface = tab ? "terminal-transcript-panel--tab" : "cmux-dashboard-view";
  await act(async () => root.render(<div className={patch.compact === false ? "terminal-transcript-panel" : `${surface} cmux-conversation`}>
    <ColumnNavigation.Provider value={tab ? { header: null } : null}>
      <ArchiveTranscript descriptor={descriptor} prepared={reader} compact {...patch} />
    </ColumnNavigation.Provider>
  </div>));
}
async function openWholeMessage() {
  const more = host.querySelector<HTMLButtonElement>(".cmux-own .is-user .cmux-conversation-more")!;
  expect(more.textContent).toBe("全文を表示");
  await act(async () => more.click());
}
beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); listeners = new Set(); beforeMutation = null;
  state = { descriptor, status: "ready", readerId: "fixture", sourceGeneration: "g", items: tools(), pages: [],
    olderCursor: null, newerCursor: "tail", continuation: null, reachedStart: true, reachedFence: true, loading: null,
    following: true, newTail: false, error: null, notice: null, version: 0 };
  reader = {
    getSnapshot: () => state, subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    get snapshot() { return state; }, visible: true, full: () => false, load: vi.fn(),
    setBeforeMutation: (fn: (() => void) | null) => { beforeMutation = fn; },
    setVisible: vi.fn(), setDashboardColumn: vi.fn(), setDrawnRows: vi.fn(), setSelection: vi.fn(), setAnchor: vi.fn(), cancelSearch: vi.fn(),
    setFollowing: (following: boolean) => update({ following }),
    find: vi.fn(async (predicate: (item: ArchiveItem) => boolean) => state.items.find(predicate) ?? null),
    latest: vi.fn(async () => update({ following: true, newTail: false })),
    first: vi.fn(async () => true), readBody: vi.fn(async () => ({ text: "full continuation", cursor: null, sourceText: false })),
  } as unknown as TranscriptHistoryReader;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); window.getSelection()?.removeAllRanges();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

describe("archive layout confined to a tab", () => {
  it.each([false, true])("hides Claude paste delimiters but keeps the original receipt (tab = %s)", async tab => {
    const body = "one\n  two  \nthree\nfour";
    const text = '\n\n<pasted_content id="p1">\n' + body + '\n</pasted_content id="p1">\n';
    state = { ...state, items: [item(0, "user", { text, timestamp: 1 })] };
    const onUserMessages = vi.fn();
    await render({ tab, onUserMessages });
    expect(host.querySelector(".is-user .cmux-dashboard-msg-plain")?.textContent).toBe(body);
    expect(onUserMessages).toHaveBeenCalledWith([expect.objectContaining({ text })]);
    expect(state.items[0].text).toBe(text);
  });

  it("passes the Codex attachment count with a caption without adding markers to the bubble", async () => {
    const codex = { ...descriptor, expectedAgentKind: "codex" } as const;
    const text = "describe </image>";
    state = { ...state, descriptor: codex, items: [
      item(0, "user", { text, timestamp: 1, codexImageCount: 3 }),
      // Image slots are one-based and follow the caption block.
      ...Array.from({ length: 3 }, (_, i) => item(i + 1, "attachment", { slot: i + 2 })),
    ] };
    const onUserMessages = vi.fn();
    await render({ descriptor: codex, onUserMessages });
    expect(rowKinds()).toEqual(["user"]);
    expect(host.querySelector(".is-user .cmux-dashboard-msg-plain")?.textContent).toBe(text);
    expect(onUserMessages).toHaveBeenCalledWith([expect.objectContaining({ text, codexImageCount: 3 })]);
  });

  it("shows a standalone user attachment once and never opens its raw image record", async () => {
    const codex = { ...descriptor, expectedAgentKind: "codex" } as const;
    const image = item(0, "attachment", { text: "画像 (端末で確認してください)", bodyRef: "raw" });
    state = { ...state, descriptor: codex, items: [image] };
    await render({ descriptor: codex });
    expect(rowKinds()).toEqual(["attachment"]);
    expect(host.querySelector(".cmux-own .is-user")?.textContent).toBe(image.text);
    expect(host.querySelector(".cmux-conversation-more")).toBeNull();
    expect(reader.readBody).not.toHaveBeenCalled();
  });

  it("keeps a separate image after a caption without repeating its image blocks", async () => {
    const codex = { ...descriptor, expectedAgentKind: "codex" } as const;
    state = { ...state, descriptor: codex, items: [
      item(0, "user", { text: "この画像を見て", codexImageCount: 2 }),
      item(1, "attachment", { slot: 1, text: "本文の画像" }),
      item(2, "attachment", { slot: 0, text: "別の画像", bodyRef: "raw" }),
      item(3, "attachment", { tool: "hook", text: "通知" }),
    ] };
    await render({ descriptor: codex });
    expect(rowKinds()).toEqual(["user", "attachment"]);
    expect([...host.querySelectorAll(".cmux-own .is-user")].map(node => node.textContent))
      .toEqual(["この画像を見て", "別の画像"]);
  });

  it("leaves unverified attachments in full history only", async () => {
    state = { ...state, items: [
      item(0, "attachment", { text: "添付資料（会話記録）" }),
      item(1, "attachment", { text: "通知", tool: "hook" }),
    ] };
    await render();
    expect(rowKinds()).toEqual([]);
    await render({ compact: false });
    expect(rowKinds()).toEqual(["attachment", "attachment"]);
    expect(host.textContent).toContain("添付資料（会話記録）");
    expect(host.textContent).toContain("通知");
  });

  it.each([1, 3])("replaces only the optimistic send for %i Codex images without a caption", async count => {
    const codex = { ...descriptor, expectedAgentKind: "codex" } as const;
    const session = codex.ptySessionId;
    const store = useComposerStore.getState;
    const before = store();
    try {
      const paths = ["/tmp/a.png", "/tmp/b.png", "/tmp/c.png"].slice(0, count).join("\n");
      const other = store().addDashboardOptimisticMessage(session, paths + "\n/tmp/extra.png");
      store().addDashboardOptimisticMessage(session, paths);
      state = { ...state, descriptor: codex, items: [
        item(0, "user", { text: "", timestamp: Date.now(), codexImageCount: count }),
        ...Array.from({ length: count }, (_, i) => item(i + 1, "attachment", { slot: i + 1 })),
      ] };
      await render({ descriptor: codex, onUserMessages: messages =>
        store().collapseDashboardOptimisticMessages(session, messages) });
      expect(host.querySelectorAll(".is-user")).toHaveLength(1);
      expect(rowKinds()).toEqual(["user"]);
      expect(host.querySelector(".is-user")?.textContent).toBe(`添付画像（${count}枚）`);
      expect(store().dashboardOptimisticMessagesBySession[session]?.map(message => message.id)).toEqual([other]);
    } finally {
      await act(async () => useComposerStore.setState(before));
    }
  });

  it("keeps literal Codex tags in the bubble and the expanded body", async () => {
    const codex = { ...descriptor, expectedAgentKind: "codex" } as const;
    const text = '\n\n<pasted_content id="p1">\none\ntwo\nthree\nfour\n</pasted_content id="p1">\n';
    state = { ...state, descriptor: codex, items: [
      item(0, "user", { text }), item(1, "user", { text: text.slice(0, text.indexOf("three")), wrappedPaste: true, bodyRef: "full" }),
    ] };
    vi.mocked(reader.readBody).mockResolvedValueOnce({ text, cursor: null, sourceText: false });
    await render({ descriptor: codex });
    expect(Array.from(host.querySelectorAll(".is-user .cmux-dashboard-msg-plain"), row => row.textContent))
      .toEqual(state.items.map(row => row.text));
    await openWholeMessage();
    expect(reader.readBody).toHaveBeenCalledWith(state.items[1], null, expect.any(AbortSignal));
    expect(host.querySelector(".cmux-archive-body pre")?.textContent).toBe(text);
  });

  it.each(["match", "different ending", "read failure"])("shows one long send while checking its preview (%s)", async outcome => {
    const session = descriptor.ptySessionId;
    const store = useComposerStore.getState;
    const before = store();
    try {
      const prefix = "長い指示".repeat(800);
      const text = prefix + "末尾";
      const id = store().addDashboardOptimisticMessage(session, text);
      const wrapped = outcome !== "different ending";
      const preview = (wrapped ? '<pasted_content id="p">\n' : "") + prefix;
      const recorded = item(0, "user", { text: preview, timestamp: Date.now(), bodyRef: "long", wrappedPaste: wrapped });
      state = { ...state, items: [recorded] };
      let finish!: () => void;
      vi.mocked(reader.readBody).mockImplementationOnce(() => new Promise((resolve, reject) => {
        finish = () => {
          if (outcome === "read failure") reject(new Error("readerBusy"));
          else resolve({ text: preview + (wrapped ? '末尾\n</pasted_content id="p">' : "別の文"), cursor: null, sourceText: false });
        };
      }));
      await render({ tail: <ConversationTail sessionId={session} />,
        onUserMessages: messages => store().collapseDashboardOptimisticMessages(session, messages) });
      const bubbles = () => [...host.querySelectorAll(".cmux-dashboard-msg.is-user")];
      const receipts = () => store().dashboardOptimisticMessagesBySession[session]?.map(message => message.id) ?? [];
      expect(reader.readBody).toHaveBeenCalledWith(recorded, null, expect.any(AbortSignal));
      expect(bubbles().map(node => node.textContent)).toEqual([text]);
      expect(receipts()).toEqual([id]);
      await act(async () => finish());
      expect(receipts()).toEqual(outcome === "match" ? [] : [id]);
      expect(bubbles()).toHaveLength(outcome === "different ending" ? 2 : 1);
      if (outcome !== "read failure") {
        expect(host.querySelector("[data-archive-row] .cmux-dashboard-msg-plain")?.textContent).toBe(prefix);
      }
      if (outcome !== "match") expect(host.querySelector("[data-dashboard-optimistic-message]")?.textContent).toBe(text);
    } finally {
      await act(async () => useComposerStore.setState(before));
    }
  });

  it("reserves only one matching preview per send and leaves failed sends alone", async () => {
    const session = descriptor.ptySessionId;
    const store = useComposerStore.getState;
    const before = store();
    try {
      const prefix = "同じ冒頭".repeat(800);
      const failed = store().addDashboardOptimisticMessage(session, prefix + "失敗");
      store().setDashboardOptimisticMessageState(session, failed, "failed");
      const sent = store().addDashboardOptimisticMessage(session, prefix + "未確認");
      store().setDashboardOptimisticMessageState(session, sent, "sent", "unconfirmed");
      const long = (i: number, text: string, timestamp = Date.now()) => item(i, "user", { text, bodyRef: "body-" + i, timestamp });
      state = { ...state, items: [long(0, prefix, Date.now() - 1), long(1, "違う冒頭"), long(2, prefix), long(3, prefix)] };
      vi.mocked(reader.readBody).mockRejectedValue(new Error("readerBusy"));
      await render({ tail: <ConversationTail sessionId={session} />,
        onUserMessages: messages => store().collapseDashboardOptimisticMessages(session, messages) });
      expect([...host.querySelectorAll("[data-archive-row]")].map(node => node.getAttribute("data-archive-row")))
        .toEqual([0, 1, 3].map(i => state.items[i].occurrenceId));
      expect([...host.querySelectorAll("[data-dashboard-optimistic-message]")].map(node => node.getAttribute("data-delivery-state")))
        .toEqual(["failed", "sent"]);
    } finally {
      await act(async () => useComposerStore.setState(before));
    }
  });

  it("hides a verified Claude paste wrapper across the preview and both body pages", async () => {
    const first = '\r\n\r\n<pasted_content id="p1">\r\none\r\ntwo';
    const last = '\r\nthree\r\nfour\r\n</pasted_content id="p1">\r\n';
    state = { ...state, items: [item(0, "user", { text: first, bodyRef: "full", wrappedPaste: true })] };
    vi.mocked(reader.readBody).mockResolvedValueOnce({ text: first, cursor: "next", sourceText: false })
      .mockResolvedValueOnce({ text: last, cursor: null, sourceText: false });
    await render();
    expect(host.querySelector(".is-user .cmux-dashboard-msg-plain")?.textContent).toBe("one\r\ntwo");
    await openWholeMessage();
    expect(host.querySelector(".cmux-archive-body pre")?.textContent).toBe("one\r\ntwo");
    await act(async () => host.querySelector<HTMLButtonElement>('.cmux-archive-body [aria-label="続きへ"]')!.click());
    expect(reader.readBody).toHaveBeenNthCalledWith(2, state.items[0], "next", expect.any(AbortSignal));
    expect(host.querySelector(".cmux-archive-body pre")?.textContent).toBe("\r\nthree\r\nfour");
  });

  const rowKinds = () => [...host.querySelectorAll("[data-archive-row]")].map(row => row.getAttribute("data-kind"));
  it("draws no tool row in a tab or in the dashboard, failed or not, and keeps the full history intact", async () => {
    for (const tab of [true, false]) {
      await render({ tab });
      expect(rowKinds()).toEqual(["user", "assistant"]);
      expect(host.querySelector(".is-agent")?.textContent).toBe("assistant 8");
      const toggle = () => host.querySelector<HTMLButtonElement>(".cmux-turn-toggle")!;
      await act(async () => toggle().click());
      expect(rowKinds()).toEqual(["user", "assistant", "assistant"]);
      expect([...host.querySelectorAll(".is-agent")].map(row => row.textContent)).toEqual(["assistant 1", "assistant 8"]);
      expect(host.querySelector("details, [data-prev-kind], .cmux-dashboard-msg-who")).toBeNull();
      expect(host.textContent).not.toMatch(/command \d|output \d|失敗|記録の詳細/);
      await act(async () => toggle().click());
    }
    await render({ tab: false, compact: false });
    expect(host.querySelectorAll("details.cmux-archive-tool")).toHaveLength(6);
    expect(rowKinds()).toEqual(state.items.map(record => record.kind));
    expect([...host.querySelectorAll("[data-prev-kind]")].map(row => row.getAttribute("data-prev-kind")))
      .toEqual(state.items.slice(0, -1).map(record => record.kind));
  });
  it("keeps the question and the interruption while the work around them is not drawn", async () => {
    state = { ...state, items: [item(0, "user"), item(1, "toolCall", { callId: "a" }),
      item(2, "toolResult", { callId: "a", failed: true }), item(3, "question"), item(4, "boundary", { text: "中断しました" })] };
    await render();
    expect(rowKinds()).toEqual(["user", "question", "boundary"]);
    expect(host.textContent).toContain("中断しました");
  });
  it("does not say there is no reply yet before the start of the record is known", async () => {
    state = { ...state, reachedStart: false,
      items: [item(0, "toolCall", { callId: "a" }), item(1, "toolResult", { callId: "a" })] };
    await render();
    expect(host.querySelector('[data-dashboard-chat-empty="work"]')).toBeNull();
  });
  it.each([false, true])("says that there is no reply yet when only work has been recorded (failed = %s)", async failed => {
    state = { ...state, items: [item(0, "toolCall", { callId: "a" }), item(1, "toolResult", { callId: "a", failed })] };
    for (const tab of [true, false]) {
      await render({ tab });
      expect(host.querySelector('[data-dashboard-chat-empty="work"]')!.textContent).toBe("まだ返事はありません");
      expect(host.querySelector("[data-archive-row]")).toBeNull();
    }
    await render({ tab: false, compact: false });
    expect(host.querySelector('[data-dashboard-chat-empty="work"]')).toBeNull();
  });
  it("finds nothing in a row the conversation does not draw, so every hit has somewhere to go", async () => {
    state = { ...state, items: [item(0, "user", { text: "needle" }), item(1, "toolCall", { text: "needle", callId: "a" }),
      item(2, "toolResult", { text: "needle", callId: "a", failed: true }), item(3, "assistant", { text: "needle found" })] };
    // The same rule the search counts its matches by.
    const matches = state.items.filter(row => matchesTranscriptQuery(row, "needle"));
    expect(matches.map(row => row.kind)).toEqual(["user", "assistant"]);
    for (const [index, match] of matches.entries()) {
      await render({ transcriptSearch: { query: "needle", targetId: match.occurrenceId, generation: 1, navigation: index + 1,
        identity: descriptorKey(descriptor), snapshotEnd: "90", sourceGeneration: "g" } });
      expect(host.querySelectorAll("[data-transcript-search-match]")).toHaveLength(matches.length);
      expect(host.querySelector<HTMLElement>('[data-transcript-search-active="true"]')!.dataset.archiveRow).toBe(match.occurrenceId);
    }
  });
  it("reveals a tool by its original occurrence in the full history and preserves body continuation", async () => {
    const target = state.items[5];
    const full = { tab: false, compact: false, targetEventId: target.occurrenceId };
    await render({ ...full, targetEventRequest: 1 });
    const tool = host.querySelector<HTMLDetailsElement>(`[data-archive-row="${target.occurrenceId}"] details`)!;
    expect(tool.open).toBe(true);
    await act(async () => tool.querySelector<HTMLButtonElement>('[aria-label="本文の続きを表示"]')!.click());
    expect(reader.readBody).toHaveBeenCalledWith(target, null, expect.any(AbortSignal));
    expect(host.querySelector(".cmux-archive-body")!.textContent).toContain("full continuation");
    await act(async () => { tool.open = false; tool.dispatchEvent(new Event("toggle")); });
    await render({ ...full, targetEventRequest: 2 });
    expect(tool.open).toBe(true);
  });
  it("opens an offscreen tool in the full history without breaking virtual spacers or source identity", async () => {
    const items = Array.from({ length: 500 }, (_, index) => item(index, "assistant"));
    items[490] = item(490, "toolCall", { target: "cargo test", callId: "far" });
    items[491] = item(491, "toolResult", { callId: "far", failed: true });
    state = { ...state, items };
    await render({ tab: false, compact: false, targetEventId: items[491].occurrenceId, targetEventRequest: 1 });
    expect(host.querySelector<HTMLDetailsElement>(`[data-archive-row="${items[491].occurrenceId}"] details`)!.open).toBe(true);
    expect(host.querySelectorAll("[data-archive-row]").length).toBeLessThanOrEqual(120);
    const log = host.querySelector("[role=log]")!;
    expect(log.firstElementChild!.getAttribute("aria-hidden")).toBe("true");
    expect(log.lastElementChild!.getAttribute("aria-hidden")).toBe("true");
  });
  it("hides jumps at a search hit only when the last page ends in view", async () => {
    const last = state.items[state.items.length - 1];
    await render();
    const log = host.querySelector<HTMLElement>("[role=log]")!;
    let top = 50;
    Object.defineProperties(log, {
      clientHeight: { value: 200 }, scrollHeight: { value: 250 },
      scrollTop: { get: () => top, set: (value: number) => { top = Math.min(value, 50); } },
    });
    await render({ transcriptSearch: { query: last.text, targetId: last.occurrenceId, generation: 1, navigation: 1,
      identity: descriptorKey(descriptor), snapshotEnd: last.sourceEnd, sourceGeneration: "g" } });
    const jumps = () => host.querySelectorAll(".cmux-dashboard-chat-latest button");
    const scroll = async (top: number) => act(async () => {
      log.scrollTop = top;
      log.dispatchEvent(new Event("scroll"));
    });
    expect(host.querySelector("[data-transcript-search-active]")?.getAttribute("data-archive-row")).toBe(last.occurrenceId);
    expect(state.following).toBe(false);
    expect(jumps()).toHaveLength(0);
    await scroll(25);
    expect(jumps()).toHaveLength(3);
    await act(async () => update({ reachedFence: false }));
    await scroll(50);
    expect(state.following).toBe(false);
    expect(jumps()).toHaveLength(3);
    await act(async () => update({ reachedFence: true }));
    expect(state.following).toBe(false);
    expect(jumps()).toHaveLength(0);
  });

  it("announces appended replies only while reading earlier rows and returns to the latest on request", async () => {
    const jumps = () => host.querySelector(".cmux-dashboard-chat-latest")!;
    await render();
    expect(jumps().querySelector("button")).toBeNull();
    await act(async () => update({ items: [...state.items, item(9, "assistant")] }));
    expect(host.querySelector(".is-agent")?.textContent).toBe("assistant 9");
    expect(host.querySelector("[data-agent-tab-arrival]")).toBeNull();
    await act(async () => update({ items: [...state.items, item(10, "toolResult", { failed: true })] }));
    expect(host.querySelector('[data-kind="toolResult"]')).toBeNull();
    expect(jumps().querySelector("button")).toBeNull();
    await act(async () => update({ following: false }));
    const log = host.querySelector<HTMLElement>("[role=log]")!;
    log.scrollTop = 100;
    expect(jumps().querySelector('[role="status"]')?.textContent).toBe("");
    expect(jumps().querySelector('[aria-label="最新へ"]')?.textContent).toBe("最新へ");
    await act(async () => update({ items: [...state.items, item(11, "assistant")], newTail: true }));
    expect(log.scrollTop).toBe(100);
    expect(host.querySelector("[data-agent-tab-arrival], .agent-tab-new-records")).toBeNull();
    const latest = jumps().querySelector<HTMLButtonElement>('[aria-label="最新へ"]')!;
    expect(latest.textContent).toBe("新しい返答最新へ");
    expect(jumps().querySelector('[role="status"]')?.textContent).toBe("新しい返答");
    expect(latest.closest("[role=log]")).toBeNull();
    await act(async () => latest.click());
    expect(reader.latest).toHaveBeenCalledTimes(1);
    expect(jumps().querySelector("button")).toBeNull();
    expect(jumps().querySelector('[role="status"]')?.textContent).toBe("");
  });
  it("shows new replies without arrival marks for reduced motion and for dashboard compact mode", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    await render();
    await act(async () => update({ items: [...state.items, item(9, "assistant")] }));
    expect(host.querySelector(".is-agent")?.textContent).toBe("assistant 9");
    expect(host.querySelector("[data-agent-tab-arrival]")).toBeNull();
    vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    await render({ tab: false });
    await act(async () => update({ items: [...state.items, item(10, "assistant")] }));
    expect(host.querySelector(".is-agent")?.textContent).toBe("assistant 10");
    expect(host.querySelector("[data-agent-tab-arrival]")).toBeNull();
  });
});
