// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArchiveTranscript, type ArchiveTranscriptProps } from "../../src/components/dashboard/ArchiveTranscript";
import { MarkdownView } from "../../src/components/dashboard/MarkdownView";
import { TranscriptHistoryReader } from "../../src/stores/transcriptHistoryStore";
import type { ArchiveItem, TranscriptBodyPage, TranscriptDescriptor, TranscriptPage } from "../../src/lib/livebrief";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), drawn: vi.fn(), parse: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(), invoke: mocks.invoke,
}));
vi.mock(import("../../src/components/dashboard/markdownModel"), async original => {
  const actual = await original();
  return { ...actual, parseMarkdown(text) { mocks.parse(text); return actual.parseMarkdown(text); } };
});
vi.mock(import("../../src/components/dashboard/DashboardLinkedText"), async original => {
  const actual = await original();
  return { ...actual, DashboardLinkedText(props) {
    mocks.drawn(props.text);
    return <actual.DashboardLinkedText {...props} />;
  } };
});
vi.mock(import("../../src/components/terminal/terminalLinkProvider"), async original => ({
  ...await original(),
  resolveTextLocalPathLinks: async text => {
    const path = "D:\\資料\\見積.md", index = text.indexOf(path);
    return index < 0 ? [] : [{ text: path, index, endIndex: index + path.length, activationUri: path }];
  },
}));

const descriptor: TranscriptDescriptor = {
  ptySessionId: "long-pty", tabId: "long-tab", expectedAgentKind: "codex", expectedAgentSessionId: "long-id",
};
const KiB = 1024;
const bytes = (text: string) => new TextEncoder().encode(text);
function pageAt(data: Uint8Array, cursor: string | null, length = 32 * KiB): TranscriptBodyPage {
  const start = Number(cursor), decoder = new TextDecoder("utf-8", { fatal: true });
  let end = Math.min(start + length, data.length);
  while ((data[end] & 0xc0) === 0x80) end--;
  return { text: decoder.decode(data.subarray(start, end)), cursor: end < data.length ? String(end) : null, sourceText: false };
}
function item(id: string, text = "冒頭", kind: ArchiveItem["kind"] = "assistant"): ArchiveItem {
  // Each long reply is complete in its own right, even when two appear in a row.
  return { occurrenceId: id, sourceStart: id, sourceEnd: String(Number(id) + 1), slot: 0, kind,
    turnEnd: kind === "assistant" ? true : undefined,
    timestamp: null, text, bodyRef: "body-" + id, callId: null, tool: null, target: null, aliases: [] };
}
function page(items: ArchiveItem[], generation = "g"): TranscriptPage {
  return { readerId: "reader-" + generation, sourceGeneration: generation, snapshotEnd: "1000", items,
    olderCursor: null, newerCursor: "next", latestCursor: "latest", scanContinuation: null,
    reachedStart: true, reachedFence: true, diagnostics: [] };
}
function pending() {
  let resolve!: (page: TranscriptBodyPage) => void;
  const promise = new Promise<TranscriptBodyPage>(done => { resolve = done; });
  return { promise, resolve };
}
const complete = (text = "冒頭から末尾") => ({ text, cursor: null, sourceText: false });
let host: HTMLDivElement, root: Root, reader: TranscriptHistoryReader;
const row = (id = "1") => host.querySelector<HTMLElement>('[data-archive-row="' + id + '"]')!;
const log = () => host.querySelector<HTMLElement>("[role=log]")!;
const markdown = (id = "1") => row(id).querySelector<HTMLElement>(".cmux-dashboard-markdown")!;
const wholeMessage = () => row().querySelector<HTMLButtonElement>(".is-agent > button.cmux-conversation-more");
const retry = (id = "1") => row(id).querySelector<HTMLButtonElement>('[role="status"] > button.cmux-conversation-more');
const observed = new Set<Observer>();
class Observer {
  targets = new Set<Element>();
  constructor(public callback: IntersectionObserverCallback, public options: IntersectionObserverInit) { observed.add(this); }
  observe(target: Element) { this.targets.add(target); }
  unobserve(target: Element) { this.targets.delete(target); }
  disconnect() { observed.delete(this); }
}
async function intersect(ids = ["1"], shown = true) {
  await act(async () => {
    for (const observer of [...observed]) {
      const entries = ids.map(id => row(id)).filter(target => observer.targets.has(target))
        .map(target => ({ target, isIntersecting: shown, intersectionRatio: shown ? 1 : 0 } as IntersectionObserverEntry));
      if (entries.length) {
        expect(observer.options.root).toBe(log());
        observer.callback(entries, observer as unknown as IntersectionObserver);
      }
    }
  });
}
async function render(props?: Partial<ArchiveTranscriptProps>) {
  await act(async () => root.render(<ArchiveTranscript compact descriptor={descriptor} prepared={reader} {...props}/>));
}
async function open(items: ArchiveItem[], props?: Partial<ArchiveTranscriptProps>) {
  mocks.invoke.mockImplementation(async command => command === "open_transcript_history" ? page(items) : null);
  reader = new TranscriptHistoryReader(descriptor);
  const read = vi.spyOn(reader, "readBody").mockResolvedValue(complete());
  await render(props);
  return read;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  reader?.dispose(); host.remove(); observed.clear();
  vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals();
});

it("renders all 134 sections once, including the cut in section 17, without redrawing stable paragraphs", async () => {
  const parts = Array.from({ length: 134 }, (_, i) =>
    "## 項目" + (i + 1) + "\n\n" + "確認".repeat(i < 17 ? 79 : 96) + "・" + (i + 1));
  const text = "既存の段落\n\n" + parts.join("\n\n") + "\n\n## まとめ\n\nおしまい";
  const data = bytes(text), preview = pageAt(data, null, 8 * KiB).text;
  expect(text.length).toBe(27097);
  expect(preview.split("## ").at(-1)).toMatch(/^項目17\n/);
  const read = await open([item("1", preview)]);
  const paragraph = markdown().firstChild;
  const finish = pending();
  read.mockImplementation(async (_, cursor) => {
    const part = pageAt(data, cursor);
    return part.cursor ? part : finish.promise;
  });
  expect(read).not.toHaveBeenCalled();
  await intersect();
  expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual([null, pageAt(data, null).cursor, pageAt(data, pageAt(data, null).cursor).cursor]);
  expect(row().querySelector('[role="status"]')?.textContent).toBe("続きを読み込んでいます");
  expect(markdown().querySelectorAll("h2")).toHaveLength(17);
  await act(async () => finish.resolve(pageAt(data, read.mock.calls.at(-1)![1])));
  expect(markdown().firstChild).toBe(paragraph);
  expect(mocks.drawn.mock.calls.filter(([s]) => s === "既存の段落")).toHaveLength(1);
  expect(mocks.parse.mock.calls.map(([s]) => s.length)).toEqual([preview.length, text.length]);
  expect([...markdown().querySelectorAll("h2")].map(h => h.textContent)).toEqual([
    ...parts.map((_, i) => "項目" + (i + 1)), "まとめ",
  ]);
  expect([...markdown().querySelectorAll("p")].map(p => p.textContent)).toEqual([
    "既存の段落", ...parts.map(p => p.split("\n\n")[1]), "おしまい",
  ]);
  expect(row().querySelector('[role="status"]')).toBeNull();
  expect(wholeMessage()).toBeNull();
});

const cases = ["日本語", "🍀", "## 見出し", "| 列 | 値 |\n| --- | --- |\n| 中 | 18 |",
  "`D:\\資料\\見積.md`", "```ts\nconst msg = '答え';\n```"];
it.each([8, 32].flatMap(size => [-1, 0, 1].flatMap(delta => cases.map(fragment => ({ size, delta, fragment })))))
("matches a single Markdown render at $size KiB $delta bytes for $fragment", async ({ size, delta, fragment }) => {
  const offset = size * KiB + delta;
  const text = "a".repeat(offset - 2) + "\n\n" + fragment + "\n\n[参照](https://example.com)\n\n最後";
  const data = bytes(text);
  const read = await open([item("1", pageAt(data, null, 8 * KiB).text)]);
  read.mockImplementation(async (_, cursor) => pageAt(data, cursor));
  await intersect();
  expect(markdown().textContent?.endsWith("最後")).toBe(true);
  const expected = document.createElement("div"), other = createRoot(expected);
  try {
    await act(async () => other.render(<MarkdownView text={text}/>));
    expect(markdown().outerHTML).toBe(expected.innerHTML);
    expect(markdown().querySelector('a[title="https://example.com"]')).toBeTruthy();
    if (fragment.includes("見積")) expect(markdown().querySelector("code a")?.getAttribute("title")).toBe("D:\\資料\\見積.md");
  } finally { await act(async () => other.unmount()); }
});

it("queues only visible replies one at a time, skips departed requests and reuses completed bodies in the tab", async () => {
  const read = await open([item("1"), item("2"), item("3"), item("4", "入力", "user"), item("5", "結果", "toolResult")]);
  const first = pending();
  read.mockReturnValueOnce(first.promise);
  expect(row("5")).toBeNull();
  await intersect(["1", "2", "4"]);
  expect(read.mock.calls.map(([i]) => i.occurrenceId)).toEqual(["1"]);
  await intersect(["2"], false);
  await act(async () => first.resolve(complete()));
  expect(read).toHaveBeenCalledTimes(1);
  await intersect(["1", "2", "4"]);
  await intersect(["1", "2"], false);
  await intersect(["1", "2"]);
  expect(read.mock.calls.map(([i]) => i.occurrenceId)).toEqual(["1", "2"]);
  expect(markdown("3").textContent).toBe("冒頭");
  await render({ tabId: descriptor.tabId });
  expect(row("5")).toBeNull();
  await intersect(["1", "2", "3", "4", "5"]);
  expect(read.mock.calls.map(([i]) => i.occurrenceId)).toEqual(["1", "2", "3"]);
  for (const id of ["1", "2", "3"]) expect(markdown(id).textContent).toBe("冒頭から末尾");
});

it("preserves the selected range and defers the replacement until selection clears", async () => {
  const read = await open([item("1")]);
  const result = pending();
  read.mockReturnValueOnce(result.promise);
  await intersect();
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(markdown());
  await act(async () => { selection.addRange(range); document.dispatchEvent(new Event("selectionchange")); });
  await act(async () => result.resolve(complete()));
  expect(selection.toString()).toBe("冒頭");
  expect(markdown().textContent).toBe("冒頭");
  await act(async () => { selection.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
  expect(markdown().textContent).toBe("冒頭から末尾");
  expect(read).toHaveBeenCalledTimes(1);
});

it("keeps the preview after an interrupted page and retries from the beginning", async () => {
  const read = await open([item("1")]);
  read.mockResolvedValueOnce({ ...complete("冒頭と途中"), cursor: "more" }).mockRejectedValueOnce(new Error("readerBusy"));
  await intersect();
  expect(markdown().textContent).toBe("冒頭");
  expect(wholeMessage()?.textContent).toBe("全文を表示");
  expect(wholeMessage()?.disabled).toBe(false);
  expect(row().querySelector('[role="status"]')?.textContent).toContain("続きを読み込めませんでした");
  expect(retry()?.textContent).toBe("もう一度読み込む");
  expect(retry()?.disabled).toBe(false);
  await act(async () => retry()!.click());
  expect(read.mock.calls.map(([, cursor]) => cursor)).toEqual([null, "more", null]);
  expect(markdown().textContent).toBe("冒頭から末尾");
});

it.each(["column", "descriptor", "source", "ref", "empty"] as const)
("aborts and ignores late pages on a change of %s", async change => {
  const read = await open([item("1")]);
  const result = pending();
  read.mockReturnValueOnce(result.promise);
  await intersect();
  expect(read).toHaveBeenCalledOnce();
  const signal = read.mock.calls[0][2]!;
  if (change === "column") await render({ visible: false });
  if (change === "empty") await render({ descriptor: null });
  if (change === "descriptor") {
    await render({ descriptor: { ...descriptor, expectedAgentSessionId: "other" } });
  }
  if (change === "source" || change === "ref") {
    await act(async () => {
      reader.snapshot = { ...reader.snapshot, ...(change === "source" ? { sourceGeneration: "new" }
        : { items: [{ ...item("1"), bodyRef: "changed" }] }) };
      reader.setFollowing(false);
    });
  }
  expect(signal.aborted).toBe(true);
  await act(async () => result.resolve({ ...complete("冒頭は別の会話"), cursor: "old" }));
  expect(host.textContent).not.toContain("別の会話");
  expect(read.mock.calls.some(([, cursor]) => cursor === "old")).toBe(false);
});

it("continues the same body across a tail append and reads the new reply independently", async () => {
  const read = await open([item("1")]);
  const result = pending();
  read.mockReturnValueOnce(result.promise).mockResolvedValueOnce(complete("末尾")).mockResolvedValueOnce(complete("次の返事"));
  await intersect();
  await act(async () => {
    reader.snapshot = { ...reader.snapshot, items: [...reader.snapshot.items, item("2", "次の")] };
    reader.setFollowing(true);
  });
  await intersect(["1", "2"]);
  await act(async () => result.resolve({ ...complete("冒頭から"), cursor: "next" }));
  expect(read.mock.calls.map(([i, c]) => [i.occurrenceId, c])).toEqual([["1", null], ["1", "next"], ["2", null]]);
  expect(markdown().textContent).toBe("冒頭から末尾");
  expect(markdown("2").textContent).toBe("次の返事");
});

it("stops a 1 MiB reply at the automatic limit and keeps manual paging available", async () => {
  const data = bytes("a".repeat(1024 * KiB));
  const read = await open([item("1", pageAt(data, null, 8 * KiB).text)]);
  read.mockImplementation(async (_, cursor) => pageAt(data, cursor));
  await intersect();
  await intersect(["1"], false);
  await intersect();
  expect(read).toHaveBeenCalledTimes(3);
  expect(markdown().textContent).toHaveLength(8 * KiB);
  expect(wholeMessage()?.textContent).toBe("全文を表示");
  await act(async () => wholeMessage()!.click());
  expect(host.querySelector(".cmux-archive-body pre")!.textContent).toHaveLength(32 * KiB);
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="続きへ"]')!.click());
  expect(read.mock.calls.at(-1)![1]).toBe("32768");
});

function mockLayout() {
  const isLog = (node: HTMLElement) => node.classList.contains("cmux-archive-log");
  const height = (node: HTMLElement) => node.dataset.archiveRow
    ? node.textContent?.includes("末尾") ? 1000 : 300 : Number.parseFloat(node.style.height) || 0;
  const positions = new WeakMap<HTMLElement, number>();
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function () { return isLog(this) ? 200 : 0; });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function () {
    return [...this.children].reduce((total, child) => total + height(child as HTMLElement), 0);
  });
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(function () { return positions.get(this) ?? 0; });
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(function (top) {
    positions.set(this, Math.max(0, Math.min(top, this.scrollHeight - this.clientHeight)));
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function () {
    const h = isLog(this) ? 200 : height(this);
    const parent = this.parentElement;
    let top = 0;
    if (parent && this.dataset.archiveRow) {
      top = -parent.scrollTop;
      for (const child of parent.children) {
        if (child === this) break;
        top += height(child as HTMLElement);
      }
    }
    return { top, bottom: top + h, height: h, left: 0, right: 500, width: 500, x: 0, y: top, toJSON() {} };
  });
}
async function scroll(top: number) {
  await act(async () => { log().scrollTop = top; log().dispatchEvent(new Event("scroll")); });
}
it.each(["above", "inside", "latest"])("restores the visible line before resize notifications (%s)", async mode => {
  mockLayout();
  const read = await open([item("1"), { ...item("2", "読み返す行"), bodyRef: null }]);
  const result = pending();
  read.mockReturnValueOnce(result.promise);
  expect(log().scrollTop).toBe(400);
  if (mode !== "latest") await scroll(110);
  await intersect();
  if (mode === "above") {
    await scroll(333);
    await intersect(["1"], false);
  }
  await act(async () => result.resolve(complete()));
  expect(markdown().textContent).toBe("冒頭から末尾");
  expect(log().scrollTop).toBe(mode === "above" ? 1033 : mode === "inside" ? 110 : 1100);
  expect(reader.snapshot.following).toBe(mode === "latest");
});

it("never substitutes raw source, another preview or a repeated cursor for the reply", async () => {
  const read = await open([item("1"), item("2"), item("3")]);
  read.mockResolvedValueOnce({ ...complete(), sourceText: true }).mockResolvedValueOnce(complete("ほかの本文"))
    .mockResolvedValueOnce({ ...complete(), cursor: "same" }).mockResolvedValueOnce({ ...complete(), cursor: "same" });
  await intersect(["1", "2", "3"]);
  expect(read).toHaveBeenCalledTimes(4);
  for (const id of ["1", "2", "3"]) {
    expect(markdown(id).textContent).toBe("冒頭");
    expect(retry(id)?.textContent).toBe("もう一度読み込む");
    expect(retry(id)?.disabled).toBe(false);
  }
});

it("keeps the current link destination on reused blocks and displays a real path and a selectable tail", async () => {
  const context = { workspaceId: "w", paneId: "p", sessionId: "new", canPreviewInternally: true };
  const read = await open([item("1", "[先頭](https://example.com)\n\n冒頭")],
    { context: { ...context, sessionId: "old" } });
  read.mockResolvedValue(complete("[先頭](https://example.com)\n\n冒頭\n\n`D:\\資料\\見積.md`\n\n末尾"));
  await intersect();
  await render({ context });
  const path = markdown().querySelector("code a")!;
  expect(path.getAttribute("title")).toBe("D:\\資料\\見積.md");
  const range = document.createRange();
  range.selectNodeContents(markdown().lastChild!);
  expect(range.toString()).toBe("末尾");
  mocks.invoke.mockResolvedValueOnce({});
  await act(async () => markdown().querySelector<HTMLAnchorElement>("a")!.click());
  expect(mocks.invoke).toHaveBeenCalledWith("preview_artifact_uri_for_session_v2", { sessionId: "new", uri: "https://example.com" });
  expect(read).toHaveBeenCalledOnce();
});

it("drops unshown results when the document hides, and starts over when visible", async () => {
  const read = await open([item("1")]);
  const result = pending();
  read.mockReturnValueOnce(result.promise);
  await intersect();
  const hidden = vi.spyOn(document, "hidden", "get");
  await act(async () => { hidden.mockReturnValue(true); document.dispatchEvent(new Event("visibilitychange")); });
  expect(read.mock.calls[0][2]?.aborted).toBe(true);
  await act(async () => result.resolve(complete("冒頭と古い続き")));
  expect(markdown().textContent).toBe("冒頭");
  await act(async () => { hidden.mockReturnValue(false); document.dispatchEvent(new Event("visibilitychange")); });
  await intersect();
  expect(read).toHaveBeenCalledTimes(2);
  expect(markdown().textContent).toBe("冒頭から末尾");
});

it("does not change a selection even if its selectionchange event is still queued", async () => {
  const read = await open([item("1")]);
  const result = pending();
  read.mockReturnValueOnce(result.promise);
  await intersect();
  const selection = window.getSelection()!;
  const range = document.createRange();
  range.selectNodeContents(markdown());
  await act(async () => { selection.addRange(range); result.resolve(complete()); });
  expect(markdown().textContent).toBe("冒頭");
  await act(async () => { selection.removeAllRanges(); document.dispatchEvent(new Event("selectionchange")); });
  expect(markdown().textContent).toBe("冒頭から末尾");
});

it("bounds the per-column text cache while keeping the visible reply expanded", async () => {
  const ids = ["1", "2", "3", "4", "5"];
  const read = await open(ids.map(id => item(id, "a")));
  const data = bytes("a".repeat(96 * KiB));
  read.mockImplementation(async (_, cursor) => pageAt(data, cursor));
  await intersect(["1"]);
  for (const id of ids.slice(1)) {
    await intersect([id]);
    expect(markdown(id).textContent).toHaveLength(96 * KiB);
    await intersect([id], false);
  }
  expect(markdown("1").textContent).toHaveLength(96 * KiB);
  expect(markdown("2").textContent).toBe("a");
  await intersect(["2"]);
  expect(read.mock.calls.filter(([i]) => i.occurrenceId === "2")).toHaveLength(6);
});

it("protects the last visible reply when a page completes between observer registrations", async () => {
  const read = await open(["1", "2", "3", "4", "5"].map(id => item(id, "a")));
  const data = bytes("a".repeat(96 * KiB));
  const lastPage = pending();
  read.mockImplementation(async (reply, cursor) => reply.occurrenceId === "5" && cursor === "65536"
    ? lastPage.promise : pageAt(data, cursor));

  // Fill the 768 KiB text budget with four replies. The oldest one stays visible.
  await intersect(["1"]);
  for (const id of ["2", "3", "4"]) {
    await intersect([id]);
    await intersect([id], false);
  }
  await intersect(["5"]);
  expect(read).toHaveBeenCalledTimes(15);
  expect(markdown("1").textContent).toHaveLength(data.length);
  const first = markdown("1").firstChild;
  const previous = [...observed][0];
  await act(async () => {
    reader.snapshot = { ...reader.snapshot, items: [...reader.snapshot.items, { ...item("6"), bodyRef: null }] };
    reader.setFollowing(true);
  });
  expect(observed.has(previous)).toBe(false);
  // No intersection notification for the new observer yet.
  await act(async () => lastPage.resolve(pageAt(data, "65536")));
  expect(markdown("1").textContent).toHaveLength(data.length);
  expect(markdown("1").firstChild).toBe(first);
  expect(markdown("2").textContent).toBe("a");
  expect(markdown("5").textContent).toHaveLength(data.length);
  await intersect(["1", "5"]);
  expect(read).toHaveBeenCalledTimes(15);
});

it("keeps the paragraph below a growing row mounted when the virtual window is remeasured", async () => {
  mockLayout();
  const observers = new Set<{ callback: ResizeObserverCallback; targets: Set<Element> }>();
  vi.stubGlobal("ResizeObserver", class {
    targets = new Set<Element>();
    constructor(public callback: ResizeObserverCallback) { observers.add(this); }
    observe(target: Element) { this.targets.add(target); }
    disconnect() { observers.delete(this); }
  });
  const read = await open([item("1"), { ...item("2", "読み返す行"), bodyRef: null }]);
  const result = pending();
  read.mockReturnValueOnce(result.promise);
  await scroll(110);
  await intersect();
  await scroll(333);
  await intersect(["1"], false);
  const paragraph = markdown("2").firstChild;
  await act(async () => result.resolve(complete()));
  await act(async () => {
    for (const observer of [...observers]) {
      if (observer.targets.has(row())) observer.callback([{ target: row() } as ResizeObserverEntry], {} as ResizeObserver);
    }
  });
  expect(log().scrollTop).toBe(1033);
  expect(row("2").getBoundingClientRect().top).toBe(-33);
  expect(markdown("2").firstChild).toBe(paragraph);
  expect(mocks.drawn.mock.calls.filter(([s]) => s === "読み返す行")).toHaveLength(1);
});
