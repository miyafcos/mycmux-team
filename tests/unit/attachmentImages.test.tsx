// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArchiveItem, TranscriptDescriptor, TranscriptPage } from "../../src/lib/livebrief";
import { thumbnail } from "../../src/lib/attachmentPreviews";
import type { TranscriptHistoryReader } from "../../src/stores/transcriptHistoryStore";
import { ArchiveTranscript } from "../../src/components/dashboard/ArchiveTranscript";
import { ColumnNavigation } from "../../src/components/dashboard/DashboardChatNavigation";
import { LocalImages, OptimisticContent } from "../../src/components/dashboard/AttachmentImages";
import { useComposerStore } from "../../src/stores/composerStore";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke }));
const descriptor: TranscriptDescriptor = { ptySessionId:"pic", tabId:"tab", expectedAgentKind:"claude", expectedAgentSessionId:"session" };
const item = (start: number, count = 1): ArchiveItem => ({
  occurrenceId: `claude:session:g:${start}:0`, sourceStart:String(start), sourceEnd:String(start+1), slot:0,
  kind:"user", timestamp:start, text:"[Image #4] " + (count === 2 ? "[Image #5] " : "") + `見本${start}`,
  images: Array.from({length:count}, (_,i) => ({ id:`pic-${start}-${i}`, mime:"image/png" })),
  bodyRef:null, tool:null, callId:null, target:null, aliases:[],
});
const page = (items: ArchiveItem[], olderCursor: string | null = null): TranscriptPage => ({
  readerId:"image-reader", sourceGeneration:"g", snapshotEnd:"1000", items, olderCursor,
  newerCursor:"tail", latestCursor:"latest", scanContinuation:null, reachedStart:!olderCursor, reachedFence:true, diagnostics:[],
});
let root: Root, host: HTMLDivElement;
let urlCount = 0;
const revoked = vi.fn();
const imageCalls = () => invoke.mock.calls.filter(([cmd]) => cmd === "read_transcript_history_image");
function backend(latest: TranscriptPage, older?: TranscriptPage, bad?: string) {
  invoke.mockImplementation(async (command: string, args: { itemId?: string; request?: { cursor?: string } }) => {
    if (command === "open_transcript_history") return latest;
    if (command === "read_transcript_history_page") return args.request?.cursor === "older" ? older : latest;
    if (command === "read_transcript_history_image") {
      if (args.itemId === bad) throw new Error("invalidImage");
      return new Uint8Array([1, 2, 3]).buffer;
    }
    if (command === "refresh_transcript_history_tail") return page([]);
    return null;
  });
}
function button(label: string, node: ParentNode = document) {
  const result = node.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  expect(result, label).not.toBeNull();
  return result!;
}
const key = (key: string) => act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles:true, cancelable:true })); });
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:image-" + ++urlCount; }
    static revokeObjectURL(url: string) { revoked(url); }
  });
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width:2000, height:1000, close:vi.fn() })));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage:vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(cb => cb(new Blob(["small"], {type:"image/png"})));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  invoke.mockReset();
  revoked.mockReset();
  urlCount = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  expect(revoked).toHaveBeenCalledTimes(urlCount);
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("attachment images", () => {
  it("opens draft images, steps with the keyboard and buttons, zooms and restores focus on Escape", async () => {
    const files = ["1","2"].map(name => new File([name], name + ".png", {type:"image/png"}));
    const remove = vi.fn();
    await act(async () => root.render(<LocalImages files={files} remove={remove} />));
    const first = button("画像1を拡大");
    first.focus();
    await act(async () => first.click());
    const panel = document.querySelector('[aria-label="画像の拡大表示"]')!;
    expect(panel.textContent).toContain("1 / 2");
    await key("ArrowRight");
    expect(panel.textContent).toContain("2 / 2");
    expect(button("次の画像").disabled).toBe(true);
    await act(async () => button("前の画像").click());
    expect(panel.textContent).toContain("1 / 2");
    await act(async () => button("次の画像").click());
    await key("ArrowLeft");
    const full = panel.querySelector("img")!;
    await act(async () => { full.dispatchEvent(new Event("load")); });
    await act(async () => button("等倍").click());
    expect(panel.querySelector(".cmux-image-frame")?.getAttribute("data-actual")).toBe("true");
    await act(async () => button("画面に合わせる").click());
    await key("Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(first);
    expect(remove).not.toHaveBeenCalled();
    await act(async () => first.click());
    await act(async () => button("画像を閉じる").click());
    await act(async () => first.click());
    await act(async () => { document.querySelector(".cmux-overlay-backdrop")!.dispatchEvent(new MouseEvent("mousedown", { bubbles:true })); });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("bounds full-size files on unacknowledged receipts without losing retry text or displaying paths", async () => {
    const store = useComposerStore.getState();
    const files = [1,2,3,4].map(n => new File(["x"], n + ".png", {type:"image/png"}));
    const text = ["本文", ...files.map(f => "D:/sample/" + f.name)].join("\n");
    for (const session of ["a","b","b"]) store.addDashboardOptimisticMessage(session, text, files);
    const receipts = useComposerStore.getState().dashboardOptimisticMessagesBySession;
    expect(receipts.a[0].images).toBeUndefined();
    expect(receipts.a[0].text).toBe(text);
    expect(receipts.b.flatMap(m => m.images)).toHaveLength(8);
    await act(async () => root.render(<OptimisticContent message={receipts.a[0]} />));
    expect(host.textContent).toBe("本文添付画像（4枚）");
    useComposerStore.setState({ dashboardOptimisticMessagesBySession: store.dashboardOptimisticMessagesBySession,
      dashboardSentAtBySession: store.dashboardSentAtBySession });
  });

  it("copies the displayed raster as a PNG and reports clipboard denial", async () => {
    const write = vi.fn(async (_items: unknown[]) => {});
    const navigatorBefore = navigator;
    vi.stubGlobal("navigator", Object.create(navigatorBefore, { clipboard: { value:{write} } }));
    vi.stubGlobal("ClipboardItem", class { constructor(public data: Record<string, Promise<Blob>>) {} });
    const files = [new File(["gif"], "example.gif", {type:"image/gif"})];
    await act(async () => root.render(<LocalImages files={files} />));
    await act(async () => button("画像1を拡大").click());
    const img = document.querySelector<HTMLImageElement>(".cmux-image-frame img")!;
    Object.defineProperties(img, {naturalWidth:{value:320}, naturalHeight:{value:180}});
    await act(async () => { img.dispatchEvent(new Event("load")); });
    await act(async () => button("画像をコピー").click());
    const data = (write.mock.calls[0][0][0] as {data:Record<string,Promise<Blob>>}).data;
    expect((await data["image/png"]).type).toBe("image/png");
    expect(document.body.textContent).toContain("コピーしました");
    write.mockRejectedValueOnce(new Error("denied"));
    await act(async () => button("画像をコピー").click());
    expect(document.body.textContent).toContain("コピーできませんでした");
  });

  it.each([true,false])("renders one and two images in the same user rows, tab=%s", async tab => {
    backend(page([item(201), item(202,2)]));
    await act(async () => root.render(
      <ColumnNavigation.Provider value={tab ? { header: null } : null}>
        <ArchiveTranscript descriptor={descriptor} compact />
      </ColumnNavigation.Provider>
    ));
    expect(host.querySelectorAll(".cmux-image-gallery-open")).toHaveLength(tab ? 0 : 1);
    const rows = host.querySelectorAll(".cmux-dashboard-msg.is-user");
    expect([...rows].map(row => row.querySelectorAll("img").length)).toEqual([1,2]);
    expect(host.textContent).not.toMatch(/\[Image #|添付資料/);
    expect(host.textContent).toContain("見本202");
    await act(async () => button("画像1を拡大", rows[0]).click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("1 / 3");
    await key("ArrowRight");
    expect(imageCalls().at(-1)?.[1]).toEqual({request:descriptor, itemId:"pic-202-0"});
    await key("Escape");
  });

  it("caps concurrent reads, drops cancelled work and keeps only 32 downscaled blobs", async () => {
    const read = vi.fn(async () => new ArrayBuffer(8));
    const reader = { readImage:read } as unknown as TranscriptHistoryReader;
    const source = (i:number) => ({ image:{id:"queued-" + i, mime:"image/png"}, reader, occurrenceId:"r" + i });
    const abort = new AbortController();
    const enqueue = (i:number) => thumbnail(source(i), new AbortController().signal);
    const first = enqueue(0), second = enqueue(1);
    const third = thumbnail(source(2), abort.signal);
    expect(read).toHaveBeenCalledTimes(2);
    abort.abort();
    await expect(third).rejects.toThrow("cancelled");
    await Promise.all([first,second]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.mocked(HTMLCanvasElement.prototype.toBlob).mock.instances[0]).toMatchObject({width:256,height:128});
    for (let i=3; i<=34; i++) await enqueue(i);
    const calls = read.mock.calls.length;
    await enqueue(34);
    expect(read).toHaveBeenCalledTimes(calls);
    await enqueue(0);
    expect(read).toHaveBeenCalledTimes(calls+1);
  });

  it("waits for visibility, requests only an id and descriptor and falls back on damaged data", async () => {
    backend(page([item(203,2)]), undefined, "pic-203-1");
    const observers: Array<(entries: {isIntersecting:boolean}[]) => void> = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: typeof observers[number]) { observers.push(cb); }
      observe() {}
      disconnect() {}
    });
    await act(async () => root.render(<ArchiveTranscript descriptor={descriptor} compact />));
    expect(imageCalls()).toHaveLength(0);
    await act(async () => observers.forEach(cb => cb([{isIntersecting:true}])));
    expect(imageCalls().map(c => c[1])).toEqual([{request:descriptor,itemId:"pic-203-0"},{request:descriptor,itemId:"pic-203-1"}]);
    expect(host.textContent).toContain("[Image #5] 見本203");
    expect(host.textContent).not.toContain("[Image #4]");
    expect(host.textContent).toContain("添付資料（会話記録）");
    await act(async () => observers[0]([{isIntersecting:false}]));
    expect(host.querySelector("img")).toBeNull();
  });

  it("loads older gallery entries on scroll and jumps to the exact old user row without replaying history", async () => {
    // Fill the conversation viewport so only the gallery can request the older page.
    const notes = Array.from({ length: 8 }, (_, i) => ({ ...item(304 + i, 0), text: `follow-up ${i}` }));
    backend(page([item(302), item(303), ...notes], "older"), { ...page([item(301)]), reachedFence: false });
    const reads = () => invoke.mock.calls.filter(([c]) => c === "read_transcript_history_page");
    await act(async () => root.render(<ArchiveTranscript descriptor={descriptor} compact />));
    expect(reads()).toHaveLength(0);
    await act(async () => button("画像").click());
    const grid = document.querySelector<HTMLElement>(".cmux-image-gallery")!;
    expect(grid.querySelectorAll("img")).toHaveLength(2);
    expect(reads()).toHaveLength(0);
    await act(async () => button("画像1を拡大", grid).click());
    expect(imageCalls().at(-1)?.[1].itemId).toBe("pic-303-0");
    await key("Escape");
    Object.defineProperties(grid, {scrollHeight:{value:900},clientHeight:{value:400},scrollTop:{value:475}});
    await act(async () => { grid.dispatchEvent(new Event("scroll")); grid.dispatchEvent(new Event("scroll")); });
    expect(reads().map(([, args]) => args.request.cursor)).toEqual(["older"]);
    expect(grid.querySelectorAll("img")).toHaveLength(3);
    expect(host.textContent).not.toContain("見本301");
    await act(async () => button("画像3を拡大", grid).click());
    await act(async () => button("この発言へ移動").click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(host.querySelector('[data-archive-row="claude:session:g:301:0"]')?.textContent).toContain("見本301");
    expect(reads()).toHaveLength(1);
  });
});
