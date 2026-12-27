// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks=vi.hoisted(()=>({invoke:vi.fn()}));
vi.mock("@tauri-apps/api/core",async(importOriginal)=>({...await importOriginal<typeof import("@tauri-apps/api/core")>(),invoke:mocks.invoke}));
import { TranscriptHistoryReader, archiveCacheStats, ARCHIVE_CACHE_BYTES } from "../../src/stores/transcriptHistoryStore";
import type { ArchiveItem, LiveSessionBrief, TranscriptDescriptor, TranscriptPage } from "../../src/lib/livebrief";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { recordRecentInputText, recordRecentKeystroke, useRecentInputStore } from "../../src/stores/recentInputStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { readSessionStatusSignals } from "../../src/lib/sessionStatusSignals";

const readers:TranscriptHistoryReader[]=[];
let sequence=0;
function descriptor():TranscriptDescriptor { return {ptySessionId:`pty-${++sequence}`,tabId:`tab-${sequence}`,expectedAgentKind:"claude",expectedAgentSessionId:`id-${sequence}`}; }
function item(n:number):ArchiveItem { return {occurrenceId:`g:${n}`,sourceStart:String(n*100),sourceEnd:String(n*100+100),slot:0,kind:"user",timestamp:null,text:`message ${n}`,bodyRef:null,callId:null,tool:null,target:null,aliases:[`native-${n}`]}; }
function page(from:number,to:number,patch:Partial<TranscriptPage>={}):TranscriptPage { return {readerId:"reader",sourceGeneration:"g",snapshotEnd:"100000",items:Array.from({length:to-from},(_,n)=>item(from+n)),olderCursor:from?`older-${from}`:null,newerCursor:`newer-${to}`,startCursor:"start",latestCursor:"latest",scanContinuation:null,reachedStart:from===0,reachedFence:to===1000,diagnostics:[],...patch}; }
async function settled(reader:TranscriptHistoryReader):Promise<void> { for(let n=0;n<100;n++){await new Promise((r)=>setTimeout(r,0));if(!reader.snapshot.loading)return;}throw new Error("reader did not settle"); }
beforeEach(()=>{mocks.invoke.mockReset();mocks.invoke.mockImplementation(async(command:string)=>{if(command==="close_transcript_history")return null;if(command==="open_transcript_history")return page(900,1000);throw new Error(command);});});
afterEach(()=>{for(const reader of readers.splice(0))reader.dispose();vi.useRealTimers();});
function reader(d=descriptor()):TranscriptHistoryReader {const r=new TranscriptHistoryReader(d);readers.push(r);return r;}
describe("archive discovery over multiple scan slices", () => {
  let opened: number, closed: number, available: boolean, failure: string, lastOpenedAt: number;
  const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  beforeEach(() => {
    vi.useFakeTimers();
    opened = closed = 0;
    available = false;
    failure = "recordMissing";
    mocks.invoke.mockImplementation(async (command: string, args) => {
      if (command === "open_transcript_history") {
        lastOpenedAt = Date.now();
        const readerId = `reader-${++opened}`;
        if (available) return page(999, 1000, { readerId });
        return page(0, 0, {
          readerId, sourceGeneration: "", snapshotEnd: "0", scanContinuation: "locating",
          startCursor: null, newerCursor: null, latestCursor: null, reachedStart: false,
          diagnostics: [{ reason: "locatingRecord", sourceStart: "0", sourceEnd: "0" }],
        });
      }
      if (command === "read_transcript_history_page") {
        expect(args.request.cursor).toBe("locating");
        throw failure;
      }
      if (command === "refresh_transcript_history_tail") return page(1000, 1000, { readerId: args.readerId });
      if (command === "close_transcript_history") closed++;
      return null;
    });
  });
  afterEach(() => {
    useLiveBriefStore.getState().reset();
    useComposerStore.setState({ dashboardSentAtBySession: {}, dashboardOptimisticMessagesBySession: {} });
    useRecentInputStore.setState({ recentBySession: {} });
    useSessionAttentionStore.setState({ statusSignalsBySession: {} });
  });

  it.each([1, 3])("backs off repeated full searches across %i visible columns", async columns => {
    const views = Array.from({ length: columns }, () => reader());
    await wait(4600);
    expect(opened).toBe(3 * columns); // immediate, 1.5s, 3s
    expect(views.every(r => r.snapshot.error === "recordMissing")).toBe(true);
    await wait(55_400);
    expect(opened).toBe(6 * columns); // then 6s, 12s and 24s
    expect(closed).toBe(opened);
    await wait(17_000);
    expect(opened).toBe(7 * columns); // subsequent waits bounded at 30s
  });

  it("remembers why an automatic retry is reading again", async () => {
    const view = reader();
    await wait(1000);
    expect(view.snapshot).toMatchObject({ status: "error", error: "recordMissing" });
    view.reopen(undefined, true);
    expect(view.snapshot).toMatchObject({ status: "opening", error: null, retrying: "recordMissing" });
    view.reopen();
    expect(view.snapshot).toMatchObject({ status: "opening", error: null, retrying: null });
  });

  it.each(["visible", "binding", "sent", "live"])("discovers an arriving record promptly after %s", async reason => {
    const d = descriptor();
    const view = reader(d);
    await wait(12_000);
    expect(view.snapshot.error).toBe("recordMissing");
    const before = opened;
    const id = d.ptySessionId;
    const live = (agentSessionId: string) => useLiveBriefStore.setState({ briefsBySession: {
      [id]: { ptySessionId: id, agentKind: d.expectedAgentKind, agentSessionId, telemetryHealth: "live",
        lastSuccessfulReadAt: Date.now() } as LiveSessionBrief,
    } });
    live("another-conversation");
    await wait(1600);
    expect(opened).toBe(before);
    available = true;
    if (reason === "visible") {
      view.setVisible(false);
      await wait(60_000);
      expect(opened).toBe(before);
      view.setVisible(true);
    } else if (reason === "binding") view.bind({ ...d, expectedAgentSessionId: "new" });
    else if (reason === "sent") useComposerStore.setState({ dashboardSentAtBySession: { [id]: Date.now() } });
    else live(d.expectedAgentSessionId);
    await wait(1600);
    expect(view.snapshot.status).toBe("ready");
    expect(opened).toBe(before + 1);
  });

  function missingBrief(d: TranscriptDescriptor, revision: number, generation = 1) {
    useLiveBriefStore.getState().applyBrief({
      ptySessionId: d.ptySessionId, agentKind: d.expectedAgentKind, agentSessionId: d.expectedAgentSessionId,
      ptyInstanceId: "instance", ptyGeneration: generation, ptyInputRevision: revision,
      briefRevision: revision, serviceEpoch: "epoch", updatedAt: Date.now(),
      telemetryHealth: "unavailable", telemetryDetail: "recordNotFound", lastSuccessfulReadAt: null,
    } as LiveSessionBrief);
  }

  it.each(["terminal", "pane composer", "another window", "turn hook"])(
    "finds a first record after input from %s while live discovery is still waiting", async route => {
      const d = descriptor();
      const id = d.ptySessionId;
      missingBrief(d, 7);
      const view = reader(d);
      await wait(46_600); // Just entered the 30 s retry interval.
      expect(opened).toBe(6);
      expect(view.snapshot.error).toBe("recordMissing");
      const sentAt = Date.now();
      available = true;
      if (route === "terminal") recordRecentKeystroke(id, "first\n");
      if (route === "pane composer") recordRecentInputText(id, "first");
      if (route === "another window") missingBrief(d, 8);
      if (route === "turn hook") useSessionAttentionStore.setState({ statusSignalsBySession: {
        [id]: readSessionStatusSignals({ hook_turn_active_at: sentAt }),
      } });
      await wait(30_000);
      expect(view.snapshot.status).toBe("ready");
      expect(opened).toBe(7);
      expect(lastOpenedAt - sentAt).toBeLessThanOrEqual(1600);
    },
  );

  it("ignores prior input, a different pane or conversation, and a replacement PTY", async () => {
    const d = descriptor();
    missingBrief(d, 7);
    recordRecentInputText(d.ptySessionId, "before opening");
    reader(d);
    await wait(46_600);
    expect(opened).toBe(6);
    recordRecentInputText("different-pane", "elsewhere");
    missingBrief({ ...d, expectedAgentSessionId: "elsewhere" }, 8);
    await wait(1600);
    expect(opened).toBe(6);
    missingBrief(d, 9, 2);
    await wait(1600);
    expect(opened).toBe(6);
  });

  it("uses a late first brief as a baseline and wakes on the next matching input", async () => {
    const d = descriptor();
    const view = reader(d);
    await wait(46_600);
    missingBrief(d, 7);
    await wait(1600);
    expect(opened).toBe(6);
    missingBrief(d, 8);
    available = true;
    await wait(1600);
    expect(view.snapshot.status).toBe("ready");
    expect(opened).toBe(7);
  });

  it("coalesces a burst of input revisions and ignores it once a new search has started", async () => {
    const d = descriptor();
    missingBrief(d, 7);
    reader(d);
    await wait(46_600);
    for (let n = 8; n < 108; n++) missingBrief(d, n);
    await wait(1600);
    expect(opened).toBe(7);
    await wait(58_400);
    expect(opened).toBe(12);
  });

  it("returns to backoff after one dashboard send, even if the record stays missing", async () => {
    const d = descriptor();
    reader(d);
    await wait(46_600);
    expect(opened).toBe(6);
    useComposerStore.getState().addDashboardOptimisticMessage(d.ptySessionId, "first");
    await wait(1600);
    expect(opened).toBe(7);
    await wait(58_400);
    expect(opened).toBe(12); // One wake and five retries, not a full scan on every visible poll.
  });

  it("leaves ambiguous sources closed until a manual retry or a new binding", async () => {
    failure = "ambiguousSource";
    const view = reader();
    await wait(60_000);
    expect(view.snapshot.error).toBe("ambiguousSource");
    expect(opened).toBe(1);
    expect(closed).toBe(1);
    available = true;
    view.reopen();
    await wait(1);
    expect(view.snapshot.status).toBe("ready");
  });
});

describe("bounded archive consumers",()=>{
  it("keeps a historical dashboard window across polls even if its former end was a fence", async () => {
    vi.useFakeTimers();
    const view = reader();
    view.setDashboardColumn(true);
    await vi.advanceTimersByTimeAsync(10);
    let end = 1000;
    const atEnd = (from: number) => page(from, end, {
      snapshotEnd: String(end * 100), latestCursor: "latest-" + end, reachedFence: true,
    });
    mocks.invoke.mockImplementation(async (cmd: string, args) => {
      if (cmd === "refresh_transcript_history_tail") return atEnd(Number(args.afterCursor.split("-")[1]));
      if (cmd === "read_transcript_history_page") {
        if (args.request.cursor === "older-900") return page(800, 900);
        if (args.request.cursor === "latest-" + end) return atEnd(end - 100);
        throw new Error(args.request.cursor);
      }
      return { hasNewBytes: true };
    });
    for (let i = 0; i < 4; i++) {
      end += 100;
      await vi.advanceTimersByTimeAsync(1500);
    }
    expect(view.snapshot.pages).toHaveLength(5);
    view.setFollowing(false);
    view.setAnchor("g:935");
    await view.load("older");
    expect(view.snapshot.items[0].text).toBe("message 800");
    const kept = view.snapshot.items;
    await vi.advanceTimersByTimeAsync(3100);
    expect(view.snapshot.items).toBe(kept);
    end++;
    await vi.advanceTimersByTimeAsync(1500);
    expect(view.snapshot.items).toBe(kept);
    expect(view.snapshot.newTail).toBe(true);
    await view.latest();
    expect(view.snapshot.items.map(i => i.text)).toEqual(atEnd(end - 100).items.map(i => i.text));
    expect(view.snapshot).toMatchObject({ following: true, reachedFence: true, newTail: false, newerCursor: "newer-1401" });
  });

  it.each([4, 5])("marks new answers without evicting any of %i dashboard pages under cache pressure", async count => {
    vi.useFakeTimers();
    const large = (from: number) => page(from, from + 100, {
      items: Array.from({ length: 100 }, (_, i) => ({ ...item(from + i), text: "a".repeat(4700) })),
    });
    mocks.invoke.mockImplementation(async (cmd: string, args) => {
      if (cmd === "open_transcript_history") return large(900);
      if (cmd === "read_transcript_history_page") {
        if (args.request.cursor === "after-long") return { ...large(1000), reachedFence: true, snapshotEnd: "110000" };
        return large(Number(args.request.cursor.split("-")[1]) - 100);
      }
      if (cmd === "refresh_transcript_history_tail") {
        return { ...large(1000), reachedFence: true, snapshotEnd: "110000", latestCursor: "after-long" };
      }
      return { hasNewBytes: true };
    });
    // Keep 25 replies pinned in both variants. One reaches the byte limit
    // before the fifth page, the other reaches the page limit first.
    const windows = Array.from({ length: count === 4 ? 6 : 5 }, () => reader());
    await vi.advanceTimersByTimeAsync(5);
    const current = windows[0];
    for (const [index, r] of windows.entries()) {
      const pages = r === current ? count : index === 5 ? 1 : 5;
      for (let i = 1; i < pages; i++) await r.load("older");
      expect(r.snapshot.pages).toHaveLength(pages);
      r.setSelection(true);
    }
    current.setDashboardColumn(true);
    current.setSelection(false);
    current.setAnchor("g:650");
    const rows = current.snapshot.items;
    expect(archiveCacheStats().bytes).toBeGreaterThan(ARCHIVE_CACHE_BYTES - 480000);
    await vi.advanceTimersByTimeAsync(3100);
    expect(current.snapshot.items).toBe(rows);
    expect(current.snapshot).toMatchObject({ newTail: true, following: false, newerCursor: "newer-1000" });
    expect(archiveCacheStats().bytes).toBeLessThanOrEqual(ARCHIVE_CACHE_BYTES);
    expect(current.snapshot.notice).toBeNull();
    await current.latest();
    expect(current.snapshot.items.map(i => i.occurrenceId)).toEqual(large(1000).items.map(i => i.occurrenceId));
    expect(current.snapshot).toMatchObject({ following: true, newTail: false, newerCursor: "newer-1100" });
    expect(archiveCacheStats().bytes).toBeLessThanOrEqual(ARCHIVE_CACHE_BYTES);
  });

  it("joins small tail samples without losing signed positions, shared pages or a multi-page backlog", async () => {
    vi.useFakeTimers();
    const d = descriptor();
    const view = reader(d), other = reader(d);
    view.setDashboardColumn(true);
    await vi.advanceTimersByTimeAsync(5);
    view.setFollowing(false);
    view.setAnchor("g:905");
    other.setFollowing(false);
    const original = other.snapshot.pages[0];
    const cursors: string[] = [];
    let end = 1000;
    mocks.invoke.mockImplementation(async (cmd: string, args) => {
      if (cmd === "refresh_transcript_history_tail") {
        cursors.push(args.afterCursor);
        const from = end++;
        return page(from, end, { reachedFence: end !== 1002, snapshotEnd: String(end === 1002 ? 100500 : end * 100) });
      }
      if (cmd === "read_transcript_history_page") {
        cursors.push(args.request.cursor);
        end = 1005;
        return page(1002, end, { reachedFence: true, snapshotEnd: "100500" });
      }
      return { hasNewBytes: true };
    });
    await vi.advanceTimersByTimeAsync(4600);
    expect(cursors).toEqual(["newer-1000", "newer-1001", "newer-1002", "newer-1005"]);
    expect(view.snapshot.items.map(it => it.text)).toEqual(page(900, 1006).items.map(it => it.text));
    expect(view.snapshot.pages.length).toBeLessThanOrEqual(2);
    expect(view.snapshot).toMatchObject({ newerCursor: "newer-1006", olderCursor: "older-900", reachedFence: true, following: false });
    expect(other.snapshot.pages[0]).toBe(original);
    expect(original.items).toHaveLength(100);
    expect(other.snapshot.newerCursor).toBe("newer-1000");
  });

  it("shares one source lease and immutable pages while keeping follow/windows independent",async()=>{
    const d=descriptor();const a=reader(d),b=reader(d);await settled(a);await settled(b);
    expect(mocks.invoke.mock.calls.filter(([c])=>c==="open_transcript_history")).toHaveLength(1);
    mocks.invoke.mockImplementation(async(c:string,args:{request?:{cursor:string}})=>c==="read_transcript_history_page"?page(800,900):null);
    await a.load("older");expect(a.snapshot.items).toHaveLength(200);expect(b.snapshot.items).toHaveLength(100);expect(a.snapshot.following).toBe(false);expect(b.snapshot.following).toBe(true);
    a.dispose();expect(mocks.invoke.mock.calls.filter(([c])=>c==="close_transcript_history")).toHaveLength(0);
    b.dispose();await Promise.resolve();expect(mocks.invoke.mock.calls.filter(([c])=>c==="close_transcript_history")).toHaveLength(1);
  });
  it("reads past pages of tool work without giving up the newest one, and announces only what is drawn", async () => {
    vi.useFakeTimers();
    const r = reader();
    r.setDashboardColumn(true);
    r.setDrawnRows(item => item.kind !== "toolCall");
    await vi.advanceTimersByTimeAsync(10);
    const work = (from: number, to: number) => page(from, to).items.map(item => ({ ...item, kind: "toolCall" as const }));
    let added: ReturnType<typeof work> = [];
    mocks.invoke.mockImplementation(async (command: string, args) => {
      if (command === "refresh_transcript_history_tail") {
        const from = Number(args.afterCursor.split("-")[1]);
        return page(from, from + added.length, { items: added, snapshotEnd: String((from + added.length) * 100), reachedFence: true });
      }
      if (command !== "read_transcript_history_page") return { hasNewBytes: false };
      const end = Number(args.request.cursor.split("-")[1]);
      return page(end - 100, end, { items: work(end - 100, end) });
    });
    for (let count = 0; count < 7; count++) await r.load("older");
    expect(r.snapshot.pages).toHaveLength(8);
    expect(r.snapshot.items.at(-1)?.text).toBe("message 999");
    expect(r.snapshot.reachedFence).toBe(true);

    added = work(1000, 1002);
    await vi.advanceTimersByTimeAsync(1600);
    expect(r.snapshot.items.at(-1)?.text).toBe("message 1001");
    expect(r.snapshot.newTail).toBe(false);
    added = page(1002, 1003).items;
    await vi.advanceTimersByTimeAsync(1600);
    expect(r.snapshot.newTail).toBe(true);
  });
  it("reads what was added to tell a reply from tool work once the newest page has left the window", async () => {
    vi.useFakeTimers();
    const r = reader();
    r.setDashboardColumn(true);
    r.setDrawnRows(item => item.kind !== "toolCall");
    await vi.advanceTimersByTimeAsync(10);
    let kind: ArchiveItem["kind"] = "toolCall", end = 1000;
    mocks.invoke.mockImplementation(async (command: string, args) => {
      if (command === "refresh_transcript_history_tail") {
        const from = Number(args.afterCursor.split("-")[1]);
        return page(from, end, { items: page(from, end).items.map(item => ({ ...item, kind })), snapshotEnd: String(end * 100), reachedFence: true });
      }
      if (command !== "read_transcript_history_page") return { hasNewBytes: true };
      const from = Number(args.request.cursor.split("-")[1]);
      return page(from - 100, from);
    });
    for (let count = 0; count < 6; count++) await r.load("older");
    expect(r.snapshot.reachedFence).toBe(false);
    end = 1002;
    await vi.advanceTimersByTimeAsync(1600);
    expect(r.snapshot.newTail).toBe(false);
    kind = "assistant";
    end = 1003;
    await vi.advanceTimersByTimeAsync(1600);
    expect(r.snapshot.newTail).toBe(true);
  });
  it("evicts after five pages and can reload the evicted newer interval",async()=>{
    const r=reader();await settled(r);
    mocks.invoke.mockImplementation(async(c:string,args:{request?:{cursor:string}})=>{
      if(c!=="read_transcript_history_page")return null;
      const cursor=args.request!.cursor;const n=Number(cursor.split("-")[1]);return cursor.startsWith("older")?page(n-100,n):page(n,n+100);
    });
    for(let n=0;n<8;n++)await r.load("older");
    expect(r.snapshot.pages).toHaveLength(5);expect(r.snapshot.items).toHaveLength(500);expect(r.snapshot.items[0].text).toBe("message 100");expect(r.snapshot.reachedFence).toBe(false);
    await r.load("newer");expect(r.snapshot.items[0].text).toBe("message 200");expect(r.snapshot.items[499].text).toBe("message 699");expect(archiveCacheStats().bytes).toBeLessThanOrEqual(16*1024*1024);
  });
  it("continues the same opaque context token without memoizing a partial reply forever",async()=>{
    let calls=0;mocks.invoke.mockImplementation(async(c:string)=>{if(c==="open_transcript_history")return page(990,1000,{items:[item(999)],olderCursor:null,newerCursor:null,startCursor:null,latestCursor:null,scanContinuation:"context"});if(c==="read_transcript_history_page"){calls++;return calls<3?page(990,1000,{items:[item(999)],olderCursor:null,newerCursor:null,startCursor:null,latestCursor:null,scanContinuation:"context"}):page(990,1000);}return null;});
    const r=reader();await settled(r);expect(calls).toBe(3);expect(r.snapshot.items).toHaveLength(10);expect(new Set(r.snapshot.items.map((i)=>i.occurrenceId)).size).toBe(10);
  });
  it("closes a delayed initial response and never revives the disposed view",async()=>{
    let resolve!:(p:TranscriptPage)=>void;mocks.invoke.mockImplementation((c:string)=>c==="open_transcript_history"?new Promise<TranscriptPage>((r)=>{resolve=r;}):Promise.resolve(null));
    const r=reader();await Promise.resolve();await Promise.resolve();r.dispose();resolve(page(0,1));await new Promise((r)=>setTimeout(r,0));
    expect(r.snapshot.status).toBe("closed");expect(mocks.invoke).toHaveBeenCalledWith("close_transcript_history",{readerId:"reader"});
  });
  it("pins selection, retains an old source on rollover, and only reopens explicitly",async()=>{
    const r=reader();await settled(r);r.setSelection(true);await r.load("older");expect(mocks.invoke.mock.calls.filter(([c])=>c==="read_transcript_history_page")).toHaveLength(0);
    r.setSelection(false);r.freeze();expect(r.snapshot.items).toHaveLength(100);expect(r.snapshot.status).toBe("frozen");expect(r.snapshot.following).toBe(false);
    const next=descriptor();r.reopen(next);await settled(r);expect(r.snapshot.descriptor).toEqual(next);expect(mocks.invoke.mock.calls.filter(([c])=>c==="open_transcript_history")).toHaveLength(2);
  });
  it("finishes a missing target at byte zero and does not leave it queued forever",async()=>{
    const r=reader();await settled(r);mocks.invoke.mockImplementation(async(c:string)=>c==="read_transcript_history_page"?page(0,10):null);
    expect(await r.find((i)=>i.text==="absent")).toBeNull();expect(r.snapshot.notice).toBe("targetMissing");expect(r.snapshot.reachedStart).toBe(true);
  });  it("rejects duplicate legacy aliases beyond the five-page retained window",async()=>{
    const r=reader();await settled(r);
    mocks.invoke.mockImplementation(async(c:string,args:{request?:{cursor:string}})=>{
      if(c==="refresh_transcript_history_tail")return page(1000,1000,{reachedFence:true});
      if(c!=="read_transcript_history_page")return null;
      const cursor=args.request!.cursor;const n=cursor==="latest"?1000:Number(cursor.split("-")[1]);const p=page(Math.max(0,n-100),n);
      p.items=p.items.map((i)=>i.text==="message 990"||i.text==="message 100"?{...i,aliases:["repeated-alias"]}:i);return p;
    });
    expect(await r.find((i)=>i.aliases.includes("repeated-alias"),{unique:true,fromLatest:true})).toBeNull();
    expect(r.snapshot.notice).toBe("ambiguousTarget");expect(r.snapshot.pages.length).toBeLessThanOrEqual(5);
  });
  it("restores a unique evicted target only after scanning to the source beginning",async()=>{
    const r=reader();await settled(r);
    mocks.invoke.mockImplementation(async(c:string,args:{request?:{cursor:string}})=>{
      if(c==="refresh_transcript_history_tail")return page(1000,1000,{reachedFence:true});
      if(c!=="read_transcript_history_page")return null;
      const cursor=args.request!.cursor;const n=cursor==="latest"?1000:Number(cursor.split("-")[1]);return page(Math.max(0,n-100),n);
    });
    const target=await r.find((i)=>i.aliases.includes("native-990"),{unique:true,fromLatest:true});
    expect(target?.text).toBe("message 990");expect(r.snapshot.items.some((i)=>i.occurrenceId===target?.occurrenceId)).toBe(true);
    expect(r.snapshot.items).toHaveLength(100);expect(r.snapshot.notice).toBeNull();
    expect(mocks.invoke.mock.calls.filter(([c])=>c==="read_transcript_history_page").length).toBeGreaterThan(5);
  });
  it("validates at the signed end after a start jump and only reuses an unchanged complete tail", async () => {
    const r = reader();
    await settled(r);
    const end = r.snapshot.pages[0];
    let grew = false;
    mocks.invoke.mockReset().mockImplementation(async (command: string, args) => {
      if (command === "refresh_transcript_history_tail") {
        expect(args.afterCursor).toBe("newer-1000");
        return grew ? page(1000, 1002, { reachedFence: true, snapshotEnd: "100200", latestCursor: "end-1002" })
          : page(1000, 1000);
      }
      if (command !== "read_transcript_history_page") return null;
      if (args.request.cursor === "start") return page(0, 100);
      expect(args.request.cursor).toBe("end-1002");
      return page(902, 1002, { reachedFence: true, snapshotEnd: "100200", latestCursor: "end-1002" });
    });
    expect(await r.first()).toBe(true);
    await r.latest();
    expect(mocks.invoke).toHaveBeenCalledTimes(2);
    expect(r.snapshot.pages[0]).toBe(end);
    expect(r.snapshot.following).toBe(true);
    grew = true;
    expect(await r.first()).toBe(true);
    await r.latest();
    expect(r.snapshot.items.at(-1)?.text).toBe("message 1001");
    expect(r.snapshot.pages).toHaveLength(1);
    expect(r.snapshot.error).toBeNull();
  });

  it("does not restore a cached end when validation fails", async () => {
    const r = reader();
    await settled(r);
    mocks.invoke.mockResolvedValueOnce(page(0, 100));
    expect(await r.first()).toBe(true);
    mocks.invoke.mockRejectedValueOnce("cursorExpired");
    await r.latest();
    expect(r.snapshot.items[0].text).toBe("message 0");
    expect(r.snapshot.error).toBe("cursorExpired");
    expect(r.snapshot.status).toBe("frozen");
  });

  it("replaces a long transcript with just one start-page request", async () => {
    const d = descriptor();
    const tail = page(999900, 1000000, { snapshotEnd: "100000000", reachedFence: true });
    mocks.invoke.mockImplementation(async (command: string) => command === "open_transcript_history" ? tail : null);
    const r = reader(d), peer = reader(d);
    await settled(r); await settled(peer);
    mocks.invoke.mockClear().mockResolvedValue(page(0, 100, { snapshotEnd: tail.snapshotEnd }));
    expect(await r.first()).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
    expect(mocks.invoke).toHaveBeenCalledWith("read_transcript_history_page", { request: { readerId: "reader", cursor: "start", limit: 100 } });
    expect(r.snapshot.pages).toHaveLength(1);
    expect(r.snapshot.items[0].text).toBe("message 0");
    expect(r.snapshot.following).toBe(false);
    expect(peer.snapshot.items[0].text).toBe("message 999900");
    expect(await r.first()).toBe(true);
    expect(mocks.invoke).toHaveBeenCalledTimes(1);
  });
  it("keeps the previous window when the start request is cancelled or expires", async () => {
    const r = reader(); await settled(r);
    const items = r.snapshot.items;
    mocks.invoke.mockResolvedValueOnce(page(0, 100));
    const pending = r.first(); r.cancelSearch();
    expect(await pending).toBe(false);
    expect(r.snapshot.items).toBe(items);
    expect(r.snapshot.loading).toBeNull();
    const fresh = reader(); await settled(fresh);
    mocks.invoke.mockRejectedValueOnce("cursorExpired");
    expect(await fresh.first()).toBe(false);
    expect(fresh.snapshot.error).toBe("cursorExpired");
    expect(fresh.snapshot.items[0].text).toBe("message 900");
  });
  it("chooses the latest label occurrence and stops a busy first-search without spinning",async()=>{
    const r=reader();await settled(r);expect((await r.find((i)=>i.kind==="user"))?.text).toBe("message 999");
    mocks.invoke.mockRejectedValue(new Error("readerBusy"));expect(await r.first()).toBe(false);expect(r.snapshot.notice).toBe("readerBusy");
    expect(mocks.invoke.mock.calls.filter(([c])=>c==="read_transcript_history_page")).toHaveLength(3);
  });
  it("drains bounded body verification before exposing text and aborts when the viewer closes",async()=>{
    const r=reader();await settled(r);let count=0;
    mocks.invoke.mockImplementation(async(c:string)=>c==="read_transcript_history_body"?++count===1?{text:"",cursor:"verify",sourceText:true,validationPending:true}:{text:"verified",cursor:"32768",sourceText:true,validationPending:false}:null);
    expect((await r.readBody({...item(1),bodyRef:"raw-body"},null)).text).toBe("verified");expect(count).toBe(2);
    const abort=new AbortController();let resolve!:(p:unknown)=>void;mocks.invoke.mockImplementation((c:string)=>c==="read_transcript_history_body"?new Promise((r)=>{resolve=r;}):Promise.resolve(null));
    const pending=r.readBody({...item(1),bodyRef:"raw-body"},null,abort.signal);await Promise.resolve();await Promise.resolve();abort.abort();resolve({text:"",cursor:"verify",sourceText:true,validationPending:true});
    await expect(pending).rejects.toThrow("cursorExpired");
  });
  it("catches a tail backlog across successive pages without moving a historical consumer",async()=>{
    vi.useFakeTimers();const d=descriptor();const a=reader(d),b=reader(d);await vi.advanceTimersByTimeAsync(10);b.setFollowing(false);
    mocks.invoke.mockImplementation(async(c:string,args:{request?:{cursor:string}})=>{
      if(c==="refresh_transcript_history_tail")return page(1000,1100,{reachedFence:false,snapshotEnd:"130000"});
      if(c==="read_transcript_history_page"){const n=Number(args.request!.cursor.split("-")[1]);return page(n,n+100,{reachedFence:n+100===1300,snapshotEnd:"130000"});}return {hasNewBytes:true};
    });
    await vi.advanceTimersByTimeAsync(1500);await vi.advanceTimersByTimeAsync(20);
    expect(a.snapshot.items.at(-1)?.text).toBe("message 1299");expect(a.snapshot.reachedFence).toBe(true);
    expect(b.snapshot.items.at(-1)?.text).toBe("message 999");expect(b.snapshot.newTail).toBe(true);
  });

  it("releases lease-bound cached bodies after the final consumer closes",async()=>{
    const d=descriptor();const a=reader(d),b=reader(d);await settled(a);await settled(b);const before=archiveCacheStats().bytes;expect(before).toBeGreaterThan(0);
    a.dispose();expect(archiveCacheStats().bytes).toBe(before);b.dispose();expect(archiveCacheStats()).toEqual({bytes:0,pages:0,connections:0});
  });

});
