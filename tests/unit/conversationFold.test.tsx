// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArchiveTranscript, type ArchiveTranscriptProps } from "../../src/components/dashboard/ArchiveTranscript";
import { clearMadeFilesCache } from "../../src/components/dashboard/MadeFiles";
import { QuestionCard } from "../../src/components/dashboard/QuestionCard";
import { QUESTION_CARD_WAIT_MS } from "../../src/components/dashboard/questionCardWait";
import type { ArchiveItem, LiveSessionBrief, TranscriptDescriptor, TranscriptPage } from "../../src/lib/livebrief";
import { ingestAskQuestionLines, useAskQuestionStore } from "../../src/stores/askQuestionStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { __resetToastStoreForTests, useToastStore } from "../../src/stores/toastStore";
import { descriptorKey, TranscriptHistoryReader } from "../../src/stores/transcriptHistoryStore";
import { sampleSeat } from "../helpers/sampleSeat";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke,
}));

const descriptor: TranscriptDescriptor = {
  ptySessionId: "fold-pty", tabId: "fold-tab", expectedAgentKind: "codex", expectedAgentSessionId: "fold-id",
};
const id = (n: number) => "codex:fold-id:g:" + n + ":0";
function item(n: number, kind: ArchiveItem["kind"], text: string, fields: Partial<ArchiveItem> = {}): ArchiveItem {
  return {
    occurrenceId: id(n), sourceStart: String(n), sourceEnd: String(n + 1), slot: 0, kind, text,
    timestamp: null, bodyRef: null, callId: null, tool: null, target: null, aliases: [], ...fields,
  };
}
function page(items: ArchiveItem[], fields: Partial<TranscriptPage> = {}): TranscriptPage {
  return {
    readerId: "fold-reader", sourceGeneration: "g", snapshotEnd: "1000", items, startCursor: "first",
    olderCursor: null, newerCursor: "tail", latestCursor: "latest", scanContinuation: null,
    reachedStart: true, reachedFence: true, diagnostics: [], ...fields,
  };
}

let host: HTMLDivElement, root: Root, reader: TranscriptHistoryReader;
const log = () => host.querySelector<HTMLElement>("[role=log]")!;
const row = (n: number) => log().querySelector<HTMLElement>('[data-archive-row="' + id(n) + '"]');
const line = (n: number) => log().querySelector<HTMLElement>('.cmux-turn-line[data-turn-line="' + id(n) + '"]')!;
const toggle = (n: number) => line(n).querySelector<HTMLButtonElement>(".cmux-turn-toggle")!;
const drawn = () => [...log().querySelectorAll<HTMLElement>("[data-archive-row]")].map(node => node.dataset.archiveRow);
const click = async (button: HTMLButtonElement) => { await act(async () => button.click()); };

/** No card has come for the question in all the time one may take. */
const withoutCard = () => act(async () => new Promise(resolve => setTimeout(resolve, QUESTION_CARD_WAIT_MS + 50)));

function seat(kind: "working" | "needs_answer" | "ended") {
  useSessionAttentionStore.setState({
    seatBySession: { [descriptor.ptySessionId]: sampleSeat(kind, { turn_active: kind !== "ended" }) },
  });
}

async function render(props: Partial<ArchiveTranscriptProps> = {}) {
  await act(async () => root.render(<ArchiveTranscript compact descriptor={descriptor} prepared={reader} {...props} />));
}

async function open(latest: TranscriptPage, pages: Record<string, TranscriptPage> = {}) {
  invoke.mockImplementation(async (command, args) => {
    if (command === "open_transcript_history") return latest;
    if (command === "refresh_transcript_history_tail") return { ...latest, items: [] };
    if (command === "read_transcript_history_page") {
      const cursor = args.request.cursor;
      return cursor === "latest" ? latest : pages[cursor];
    }
    if (command === "heartbeat_transcript_history") return { hasNewBytes: false };
    if (command === "resolve_local_path_links") return args.candidates.map(() => null);
    if (command === "local_file_times") return args.paths.map((path: string) => ({ path, changedAt: 13_000 }));
    return null;
  });
  reader = new TranscriptHistoryReader(descriptor);
  await render();
}

// These short conversations fit in the mounted window. Show two rows at a time in jsdom.
function viewport() {
  const node = log();
  const rows = () => [...node.querySelectorAll<HTMLElement>("[data-archive-row]")];
  const extent = () => rows().length * 75;
  let top = extent() - 150;
  Object.defineProperties(node, {
    clientHeight: { value: 150 },
    scrollHeight: { get: extent },
    scrollTop: { get: () => top, set: (y: number) => { top = Math.max(0, Math.min(y, extent() - 150)); } },
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.dataset.archiveRow ? new DOMRect(0, rows().indexOf(this) * 75 - top, 600, 75) : new DOMRect(0, 0, 600, 150);
  });
  return node;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  invoke.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  reader?.dispose();
  host.remove();
  useSessionAttentionStore.setState({ seatBySession: {} });
  useLiveBriefStore.setState({ briefsBySession: {} });
  useAskQuestionStore.getState().resetForTests();
  clearMadeFilesCache();
  __resetToastStoreForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens and closes progress reports with one last step and keeps focus on the toggle", async () => {
  await open(page([
    item(0, "user", "確認して", { timestamp: 1000 }),
    item(1, "assistant", "調べます", { turnEnd: false }),
    item(2, "toolCall", "hidden command"),
    item(3, "assistant", "確認中です", { turnEnd: false }),
    item(4, "assistant", "終わりました", { turnEnd: true, timestamp: 186000 }),
  ]));
  expect(drawn()).toEqual([id(0), id(4)]);
  expect(row(4)?.firstElementChild).toBe(line(4));
  expect([...toggle(4).querySelectorAll("span")].map(span => span.textContent)).toEqual(["3分05秒", "途中の報告 2 件"]);
  expect(toggle(4).getAttribute("aria-expanded")).toBe("false");
  expect(line(4).lastElementChild?.classList.contains("cmux-turn-copy")).toBe(true);
  await click(toggle(4));
  expect(drawn()).toEqual([id(0), id(1), id(3), id(4)]);
  expect(row(1)?.firstElementChild).toBe(line(4));
  expect(document.activeElement).toBe(toggle(4));
  expect(toggle(4).getAttribute("aria-expanded")).toBe("true");
  expect([...log().querySelectorAll<HTMLElement>("[data-step]")].map(step =>
    [step.dataset.step, step.querySelector(".is-agent")?.textContent])).toEqual([["", "調べます"], ["last", "確認中です"]]);
  await click(toggle(4));
  expect(drawn()).toEqual([id(0), id(4)]);
  expect(log().querySelector("[data-step]")).toBeNull();
  expect(toggle(4).getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(toggle(4));
});

it("keeps files below the final reply when its progress reports open and close", async () => {
  await open(page([
    item(0, "user", "目次を作って", { timestamp: 1000 }),
    item(1, "assistant", "目次を作成します", { turnEnd: false }),
    item(2, "toolCall", "write outline", { tool: "Write", target: "/work/outline.md" }),
    item(3, "assistant", "outline.md を作成しました", { turnEnd: true, timestamp: 3000 }),
  ]));
  const expectFiles = () => {
    expect(log().querySelectorAll(".cmux-made-files")).toHaveLength(1);
    const files = row(3)!.querySelector(".is-agent + .cmux-made-files")!;
    expect(files.querySelector(".cmux-made-files-title")?.textContent).toBe("できた物 1 件");
    expect(files.querySelector('a[title="/work/outline.md"]')?.textContent).toBe("outline.md");
    expect(row(2)).toBeNull();
  };
  expectFiles();
  await click(toggle(3));
  expect(row(1)?.dataset.step).toBe("last");
  expectFiles();
  await click(toggle(3));
  expect(row(1)).toBeNull();
  expectFiles();
});

it("shows a later edit only under the reply that made it", async () => {
  const write = { tool: "Edit", target: "/work/outline.md" };
  await open(page([
    item(0, "user", "目次を直して", { timestamp: 1000 }),
    item(1, "toolCall", "edit outline", write),
    item(2, "assistant", "outline.md を直しました", { turnEnd: true, timestamp: 2000 }),
    item(3, "user", "見出しを足して", { timestamp: 12_000 }),
    item(4, "toolCall", "edit outline", write),
    item(5, "assistant", "outline.md を直しました", { turnEnd: true, timestamp: 14_000 }),
  ]));

  expect(row(2)!.querySelector(".cmux-made-files")).toBeNull();
  expect(row(5)!.querySelector(".cmux-made-files a")?.textContent).toBe("outline.md");
});

it("treats only the last reply in each unmarked exchange as final", async () => {
  await open(page([
    item(0, "user", "一つ目"), item(1, "assistant", "途中"), item(2, "assistant", "完了"),
    item(3, "user", "二つ目"), item(4, "assistant", "開始"), item(5, "assistant", "確認"), item(6, "assistant", "終了"),
  ]));
  expect(drawn()).toEqual([id(0), id(2), id(3), id(6)]);
  expect(toggle(2).textContent).toBe("途中の報告 1 件");
  expect(toggle(6).textContent).toBe("途中の報告 2 件");
});

const inProgress = () => page([
  item(0, "user", "前の依頼"), item(1, "assistant", "以前の途中経過", { turnEnd: false }),
  item(2, "assistant", "以前の返事", { turnEnd: true }), item(3, "user", "今の依頼"),
  item(4, "assistant", "調べます", { turnEnd: false }), item(5, "assistant", "確認します", { turnEnd: false }),
  item(6, "assistant", "結果です"),
]);

it.each(["working", "needs_answer"] as const)("keeps the last exchange open while %s and folds it on completion when following", async kind => {
  seat(kind);
  await open(inProgress());
  expect(drawn()).toEqual([id(0), id(2), id(3), id(4), id(5), id(6)]);
  expect(line(6)).toBeNull();
  expect(reader.snapshot.following).toBe(true);
  await act(async () => seat("ended"));
  expect(drawn()).toEqual([id(0), id(2), id(3), id(6)]);
  expect(toggle(6).getAttribute("aria-expanded")).toBe("false");
  expect(reader.snapshot.following).toBe(true);
});

it("keeps reports and the reading position intact when work ends after scrolling up", async () => {
  seat("working");
  await open(inProgress());
  const node = viewport();
  expect(node.scrollTop).toBe(300);
  await act(async () => {
    node.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -75 }));
    node.scrollTop = 225;
    node.dispatchEvent(new Event("scroll"));
  });
  expect(reader.snapshot.following).toBe(false);
  const report = row(4)!;
  const body = report.querySelector(".is-agent")!;
  expect(body.textContent).toBe("調べます");
  expect(report.getBoundingClientRect().top).toBe(0);
  await act(async () => seat("ended"));
  expect(drawn()).toEqual([id(0), id(2), id(3), id(4), id(5), id(6)]);
  expect(line(6)).toBeNull();
  expect(log().querySelector("[data-step]")).toBeNull();
  expect(row(4)).toBe(report);
  expect(report.firstElementChild).toBe(body);
  expect(report.getBoundingClientRect().top).toBe(0);
  expect(node.scrollTop).toBe(225);
  expect(reader.snapshot.following).toBe(false);
  await act(async () => reader.setFollowing(true));
  expect(drawn()).toEqual([id(0), id(2), id(3), id(6)]);
  expect(toggle(6).getAttribute("aria-expanded")).toBe("false");
  await click(toggle(6));
  expect(toggle(6).getAttribute("aria-expanded")).toBe("true");
  expect(row(4)?.dataset.step).toBe("");
});

it("defers the heading of a lone report until following resumes", async () => {
  seat("working");
  await open(page([item(0, "user", "調べて"), item(1, "assistant", "見つかりました")]));
  await act(async () => reader.setFollowing(false));
  const body = row(1)!.querySelector(".is-agent")!;
  await act(async () => seat("ended"));
  expect(line(1)).toBeNull();
  expect(row(1)!.firstElementChild).toBe(body);
  await act(async () => reader.setFollowing(true));
  expect(row(1)!.firstElementChild).toBe(line(1));
  expect(line(1).querySelector(".cmux-turn-copy")).not.toBeNull();
});

it("leaves a page ending in progress open until there is evidence of completion", async () => {
  seat("working");
  const latest = Array.from({ length: 10 }, (_, i) => item(i + 20, i % 2 ? "assistant" : "user", "新しい文 " + i));
  await open(page(latest, { reachedStart: false, olderCursor: "older" }), {
    first: page([
      item(0, "user", "一つ目"), item(1, "assistant", "途中", { turnEnd: false }),
      item(2, "assistant", "済みました", { turnEnd: true }),
      item(3, "user", "二つ目", { timestamp: 1000 }),
      item(4, "assistant", "調べます", { turnEnd: false }),
      item(5, "assistant", "確認中です", { turnEnd: false, timestamp: 4000 }),
    ], { reachedFence: false, newerCursor: "later" }),
    later: page([item(6, "assistant", "完了です", { turnEnd: true, timestamp: 7000 })], { reachedStart: false }),
  });
  await click(host.querySelector<HTMLButtonElement>('button[aria-label="最初へ"]')!);
  expect(reader.snapshot.reachedFence).toBe(false);
  expect(drawn()).toEqual([id(0), id(2), id(3), id(4), id(5)]);
  expect(toggle(2).textContent).toBe("途中の報告 1 件");
  expect(line(5)).toBeNull();
  expect(log().querySelectorAll(".cmux-turn-line")).toHaveLength(1);
  await act(async () => seat("ended"));
  expect(line(5)).toBeNull();
  expect(drawn()).toEqual([id(0), id(2), id(3), id(4), id(5)]);
  await act(async () => reader.load("newer"));
  expect(line(6)).toBeNull();
  expect(drawn()).toEqual([id(0), id(2), id(3), id(4), id(5), id(6)]);
  await act(async () => reader.setFollowing(true));
  expect(drawn()).toEqual([id(0), id(2), id(3), id(6)]);
  expect([...toggle(6).querySelectorAll("span")].map(span => span.textContent)).toEqual(["6秒", "途中の報告 2 件"]);
});

it.each(["search", "jump"] as const)("reveals only the exchange containing the folded %s target", async mode => {
  const history = inProgress();
  await open(history);
  expect(drawn()).toEqual([id(0), id(2), id(3), id(6)]);
  const node = viewport();
  const onSearchNavigation = vi.fn();
  await render(mode === "search" ? {
    transcriptSearch: {
      query: "途中経過", targetId: id(1), generation: 1, navigation: 2, identity: descriptorKey(descriptor),
      sourceGeneration: history.sourceGeneration, snapshotEnd: history.snapshotEnd,
    },
    onSearchNavigation,
  } : { targetEventId: id(1), targetEventRequest: 1 });
  expect(drawn()).toEqual([id(0), id(1), id(2), id(3), id(6)]);
  expect(toggle(2).getAttribute("aria-expanded")).toBe("true");
  expect(toggle(6).getAttribute("aria-expanded")).toBe("false");
  const target = row(1)!;
  expect(target.querySelector(".is-agent")?.textContent).toBe("以前の途中経過");
  expect(target.getBoundingClientRect().top).toBe(node.getBoundingClientRect().top);
  expect(reader.snapshot.following).toBe(false);
  if (mode === "search") {
    expect(target.dataset.transcriptSearchMatch).toBe("true");
    expect(target.dataset.transcriptSearchActive).toBe("true");
    expect(onSearchNavigation.mock.calls).toEqual([[1, 2, true, null], [1, 2, false, null]]);
  } else expect(target.dataset.transcriptJumpActive).toBe("true");
});

const preview = "a".repeat(8 * 1024);
const fullPage = preview + "b".repeat(24 * 1024);
async function openPreview() {
  vi.stubGlobal("IntersectionObserver", undefined);
  const reply = item(1, "assistant", preview, { turnEnd: true, bodyRef: "long-body" });
  await open(page([item(0, "user", "まとめて"), reply]));
  expect(row(1)?.querySelector(".is-agent")?.textContent).toBe(preview);
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const read = vi.spyOn(reader, "readBody")
    .mockResolvedValueOnce({ text: fullPage, sourceText: false, cursor: "32768" });
  const copy = line(1).querySelector<HTMLButtonElement>(".cmux-turn-copy")!;
  expect(copy.getAttribute("aria-label")).toBe("返事をコピー");
  return { read, writeText, copy };
}

it("copies consecutive final blocks together and lists all files only after the last block", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  await open(page([
    item(0, "user", "まとめて", { timestamp: 1000 }),
    item(1, "assistant", "準備中です", { turnEnd: false }),
    item(2, "toolCall", "write outline", { tool: "Write", target: "/work/outline.md" }),
    item(3, "toolCall", "write notes", { tool: "Write", target: "/work/notes.md" }),
    item(4, "assistant", "outline.md", { turnEnd: true, timestamp: 3000, bodyRef: "outline", slot: 1 }),
    item(5, "assistant", "notes.md", { turnEnd: true, timestamp: 3000, bodyRef: "notes", sourceStart: "4", sourceEnd: "5", slot: 2 }),
    item(6, "assistant", "以上です", { turnEnd: true, timestamp: 5000 }),
  ]));
  expect(drawn()).toEqual([id(0), id(4), id(5), id(6)]);
  expect(log().querySelectorAll(".cmux-turn-line")).toHaveLength(1);
  expect(log().querySelectorAll(".cmux-turn-copy")).toHaveLength(1);
  expect([...toggle(4).querySelectorAll("span")].map(span => span.textContent)).toEqual(["4秒", "途中の報告 1 件"]);
  expect(log().querySelectorAll(".cmux-made-files")).toHaveLength(1);
  expect([...row(6)!.querySelectorAll(".cmux-made-files a")].map(link => link.getAttribute("title")))
    .toEqual(["/work/outline.md", "/work/notes.md"]);
  await click(toggle(4));
  expect(row(1)!.firstElementChild).toBe(line(4));
  expect(drawn()).toEqual([id(0), id(1), id(4), id(5), id(6)]);
  const read = vi.spyOn(reader, "readBody")
    .mockResolvedValueOnce({ text: "outline.md", cursor: "more", sourceText: false })
    .mockResolvedValueOnce({ text: " を作成しました", cursor: null, sourceText: false })
    .mockResolvedValueOnce({ text: "notes.md もあります", cursor: null, sourceText: false });
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  await click(line(4).querySelector<HTMLButtonElement>(".cmux-turn-copy")!);
  expect(read.mock.calls.map(([part, cursor]) => [part.occurrenceId, cursor])).toEqual([[id(4), null], [id(4), "more"], [id(5), null]]);
  expect(writeText.mock.calls).toEqual([["outline.md を作成しました\nnotes.md もあります\n以上です"]]);
});

it("does not copy the first final block when a later block cannot be read", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  await open(page([
    item(0, "user", "内容を確認して"),
    item(1, "assistant", "前半です", { turnEnd: true }),
    item(2, "assistant", "後半", { turnEnd: true, bodyRef: "second" }),
  ]));
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.spyOn(reader, "readBody").mockRejectedValueOnce(new Error("readerBusy"));
  await click(line(1).querySelector<HTMLButtonElement>(".cmux-turn-copy")!);
  expect(writeText).not.toHaveBeenCalled();
  expect(useToastStore.getState().toasts).toMatchObject([{ kind: "error", message: "返事をコピーできませんでした" }]);
});

it("copies every page of a truncated reply exactly once", async () => {
  const { read, writeText, copy } = await openPreview();
  const end = "\n\n## まとめ\n\n末尾です。\n";
  read.mockResolvedValueOnce({ text: end, sourceText: false, cursor: null });
  await click(copy);
  expect(read.mock.calls.map(([reply, cursor]) => [reply.occurrenceId, cursor])).toEqual([[id(1), null], [id(1), "32768"]]);
  expect(writeText.mock.calls).toEqual([[fullPage + end]]);
  expect(copy.getAttribute("aria-label")).toBe("コピーしました");
  expect(useToastStore.getState().toasts).toEqual([]);
});

it.each(["read", "write"] as const)("shows an error toast without copying a partial reply on %s failure", async failure => {
  const { read, writeText, copy } = await openPreview();
  if (failure === "read") read.mockRejectedValueOnce(new Error("readerBusy"));
  else {
    read.mockResolvedValueOnce({ text: "末尾", sourceText: false, cursor: null });
    writeText.mockRejectedValueOnce(new Error("clipboard unavailable"));
  }
  await click(copy);
  expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual([null, "32768"]);
  expect(writeText.mock.calls).toEqual(failure === "read" ? [] : [[fullPage + "末尾"]]);
  expect(copy.getAttribute("aria-label")).toBe("返事をコピー");
  expect(useToastStore.getState().toasts).toMatchObject([{ kind: "error", message: "返事をコピーできませんでした" }]);
});

async function showShapeCard(callId: string | null) {
  const brief = callId ? {
    ptySessionId: descriptor.ptySessionId, agentSessionId: descriptor.expectedAgentSessionId,
    pendingPrompt: "どの形ですか？", pendingInputKind: "choice", promptEventId: "question:" + callId,
    pendingOptions: [{ id: "one", label: "丸" }, { id: "two", label: "四角" }],
  } as LiveSessionBrief : undefined;
  await act(async () => {
    useLiveBriefStore.setState({ briefsBySession: brief ? { [descriptor.ptySessionId]: brief } : {} });
    root.render(<>
      <ArchiveTranscript compact descriptor={descriptor} prepared={reader} />
      {brief && <div className="cmux-conversation-ask">
        <QuestionCard brief={brief} events={[]} targetLabel="選択" onFocusComposer={() => {}} />
      </div>}
    </>);
  });
}

it("does not repeat a question the card shows although the terminal wrapped it", async () => {
  const asked = "1月の集計表は、どの並びで出しますか？先生ごとに好みが分かれていて、React の表にも同じ並びを使います。";
  host.className = "cmux-conversation";
  seat("needs_answer");
  await open(page([item(0, "user", "形を決めて"), item(1, "question", `${asked}\n教科の順\n得点の順`, { callId: "wrapped" })]));
  // The card is about to take the question, so its text does not come and go here.
  expect(drawn()).toEqual([id(0)]);
  await withoutCard();
  expect(drawn()).toEqual([id(0), id(1)]);
  ingestAskQuestionLines(descriptor.ptySessionId, ["─".repeat(20), "☐ 並び", "1月の集計表は、どの並びで出しますか？先", "生ごとに好みが分かれていて、React", "の表にも同じ並びを使います。",
    "❯ 1. 教科の順", "2. 得点の順", "3. Type something.", "─".repeat(20), "4. Chat about this", "Enter to select · ↑/↓ to navigate · Esc to cancel"]);
  const show = (pendingPrompt?: string) => act(async () => {
    const brief = pendingPrompt ? { ptySessionId: descriptor.ptySessionId, pendingPrompt } as LiveSessionBrief : undefined;
    root.render(<>
      <ArchiveTranscript compact descriptor={descriptor} prepared={reader} />
      <div className="cmux-conversation-ask"><QuestionCard sessionId={descriptor.ptySessionId} brief={brief} events={[]} targetLabel="並び" onFocusComposer={() => {}} /></div>
    </>);
  });
  const shown = () => host.querySelector(".cmux-dashboard-qcard-prompt")?.textContent;
  await show();
  expect(shown()).toBe(asked.replace("React の", "Reactの"));
  expect(drawn()).toEqual([id(0)]);
  await show(asked);
  expect(shown()).toBe(asked);
  expect(drawn()).toEqual([id(0)]);
});

it("keeps earlier questions with identical wording when a card mounts and unmounts", async () => {
  host.className = "cmux-conversation";
  seat("needs_answer");
  await open(page([
    item(0, "user", "形を決めて"),
    item(1, "question", "どの形ですか？\n三角\n星", { callId: "earlier" }),
    item(2, "question", "どの形ですか？\n丸\n四角", { callId: "current" }),
  ]));
  const choices = (n: number) => [...row(n)!.querySelectorAll(".cmux-asked li")].map(option => option.textContent);
  await withoutCard();
  expect(drawn()).toEqual([id(0), id(1), id(2)]);
  expect(row(2)?.querySelector(".cmux-dashboard-msg-plain")?.textContent).toBe("どの形ですか？");
  expect(choices(2)).toEqual(["丸", "四角"]);
  await showShapeCard("other");
  expect(drawn()).toEqual([id(0), id(1), id(2)]);
  await showShapeCard("current");
  expect(host.querySelector(".cmux-dashboard-qcard-prompt")?.textContent).toBe("どの形ですか？");
  expect(drawn()).toEqual([id(0), id(1)]);
  expect(choices(1)).toEqual(["三角", "星"]);
  await showShapeCard(null);
  await withoutCard();
  expect(drawn()).toEqual([id(0), id(1), id(2)]);
  expect(choices(2)).toEqual(["丸", "四角"]);
}, 20_000);

it("leaves every question of a call to the card that asks them one by one", async () => {
  host.className = "cmux-conversation";
  seat("needs_answer");
  await open(page([item(0, "user", "形と色を決めて"), item(1, "question", "どの形ですか？\n丸\n四角\n\nどの色ですか？\n赤\n青", { callId: "both" })]));
  await showShapeCard("both");
  expect(drawn()).toEqual([id(0)]);
  // Before the answers go out the card lists them all, and its own text is in no record.
  const listed = (kind: string) => act(async () => root.render(<>
    <ArchiveTranscript compact descriptor={descriptor} prepared={reader} />
    <div className="cmux-conversation-ask"><section data-dashboard-question={descriptor.ptySessionId} data-ask-question-kind={kind}>
      <div className="cmux-dashboard-qcard-prompt">この答えで送りますか？</div></section></div>
  </>));
  await listed("review");
  expect(drawn()).toEqual([id(0)]);
  await listed("single");
  expect(drawn()).toEqual([id(0), id(1)]);
  await act(async () => seat("working"));
  expect(row(1)?.textContent).toBe("どの形ですか？丸四角どの色ですか？赤青");
});

it.each(["working", null] as const)("does not repeat what the card shows when the session does not say yet that it waits (%s)", async doing => {
  host.className = "cmux-conversation";
  if (doing) seat(doing); else useSessionAttentionStore.setState({ seatBySession: {} });
  await open(page([item(0, "user", "形を決めて"), item(1, "question", "どの形ですか？\n丸\n四角", { callId: "current" })]));
  // Without a card it is there to be read at once.
  expect(drawn()).toEqual([id(0), id(1)]);
  await showShapeCard("current");
  expect(host.querySelector(".cmux-dashboard-qcard-prompt")?.textContent).toBe("どの形ですか？");
  expect(drawn()).toEqual([id(0)]);
  await showShapeCard(null);
  expect(drawn()).toEqual([id(0), id(1)]);
});

it("puts the answer time before the bubble and never substitutes the question time", async () => {
  const at = new Date(2026, 7, 1, 11, 13).getTime();
  vi.spyOn(Date, "now").mockReturnValue(at);
  await open(page([
    item(0, "question", "どの色ですか？\n赤\n青", { callId: "color", timestamp: at - 60000 }),
    item(1, "toolResult", JSON.stringify({ answers: { color: ["青"] } }), { callId: "color", timestamp: at }),
    item(2, "question", "どの形ですか？\n丸\n四角", { callId: "shape", timestamp: at }),
    item(3, "toolResult", JSON.stringify({ answers: { shape: ["丸"] } }), { callId: "shape" }),
  ]));
  const time = row(0)!.querySelector<HTMLTimeElement>(".cmux-own > time.cmux-own-time")!;
  expect(time.dateTime).toBe(new Date(at).toISOString());
  expect(time.textContent).toBe("11:13");
  expect(time.nextElementSibling).toBe(row(0)!.querySelector(".is-user"));
  expect(time.nextElementSibling?.textContent).toBe("青");
  expect(row(2)?.querySelector(".cmux-own-time")).toBeNull();
  expect(row(2)?.querySelector(".is-user")?.textContent).toBe("丸");
});

it("omits the pending question and shows a recorded answer in the person's bubble", async () => {
  host.className = "cmux-conversation";
  seat("needs_answer");
  await open(page([
    item(0, "user", "色と形を決めて"),
    item(1, "question", "どの色ですか？\n赤\n青", { callId: "color" }),
    item(2, "toolResult", JSON.stringify({ answers: { color: { answers: ["青"] } } }), { callId: "color" }),
    item(3, "question", "どの形ですか？\n丸\n四角", { callId: "shape" }),
  ]));
  await withoutCard();
  expect(drawn()).toEqual([id(0), id(1), id(3)]);
  await showShapeCard("shape");
  expect(drawn()).toEqual([id(0), id(1)]);
  expect(log().textContent).not.toContain("どの形ですか？");
  const asked = row(1)!.querySelector(".cmux-asked")!;
  expect(asked.querySelector(".cmux-dashboard-msg-plain")?.textContent).toBe("どの色ですか？");
  expect([...asked.querySelectorAll("ol li")].map(choice => choice.textContent)).toEqual(["赤", "青"]);
  const answer = row(1)!.querySelector('.cmux-own .is-user[role="group"]')!;
  expect(answer.getAttribute("aria-label")).toBe("私");
  expect(answer.textContent).toBe("青");
});

it("jumps to the first human message across tool-only opening pages", async () => {
  const latest = Array.from({ length: 10 }, (_, index) =>
    item(index + 20, index % 2 ? "assistant" : "user", "最近の文 " + index));
  await open(page(latest, { olderCursor: "older", reachedStart: false }), {
    first: page([item(0, "toolCall", "call")], { reachedFence: false, newerCursor: "next" }),
    next: page([item(1, "toolResult", "result")], { reachedStart: false, reachedFence: false, newerCursor: "spoken" }),
    spoken: page([
      item(2, "user", "最初の依頼"), item(3, "assistant", "最初の返事"),
      item(4, "user", "次の依頼"), item(5, "assistant", "次の返事"),
    ], { reachedStart: false, reachedFence: false, newerCursor: "more" }),
  });
  const node = viewport();
  expect(node.scrollTop).toBeGreaterThan(0);
  expect(row(2)).toBeNull();
  await click(host.querySelector<HTMLButtonElement>('button[aria-label="最初へ"]')!);
  expect(invoke.mock.calls.filter(([name]) => name === "read_transcript_history_page")
    .map(([, args]) => args.request.cursor)).toEqual(["first", "next", "spoken"]);
  expect(drawn()).toEqual([id(2), id(3), id(4), id(5)]);
  expect(row(2)?.querySelector(".is-user")?.textContent).toBe("最初の依頼");
  expect(row(2)?.getBoundingClientRect().top).toBe(0);
  expect(node.scrollTop).toBe(0);
  expect(reader.snapshot.following).toBe(false);
});
