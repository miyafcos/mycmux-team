import { useComposerStore } from "../../src/stores/composerStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";
import { ChatTranscript } from "../../src/components/dashboard/ChatTranscript";
import { ConversationTail } from "../../src/components/dashboard/ConversationTail";
import { ColumnNavigation } from "../../src/components/dashboard/DashboardChatNavigation";
import { dashboardName, dashboardText } from "../helpers/dashboardA11y";
// @vitest-environment jsdom
import { act,StrictMode } from "react";
import {createRoot,type Root} from "react-dom/client";
import {afterEach,beforeEach,describe,expect,it,vi} from "vitest";
const mocks=vi.hoisted(()=>({invoke:vi.fn()}));
vi.mock("@tauri-apps/api/core",async(importOriginal)=>({...await importOriginal<typeof import("@tauri-apps/api/core")>(),invoke:mocks.invoke}));
import {ArchiveTranscript} from "../../src/components/dashboard/ArchiveTranscript";
import { ARCHIVE_WORK_PAGE_LIMIT, TranscriptHistoryReader } from "../../src/stores/transcriptHistoryStore";
import type {ArchiveItem,TranscriptPage,TranscriptDescriptor} from "../../src/lib/livebrief";
let root:Root;let host:HTMLDivElement;let reader:TranscriptHistoryReader|null=null;
const descriptor:TranscriptDescriptor={ptySessionId:"view-pty",tabId:"view-tab",expectedAgentKind:"claude",expectedAgentSessionId:"view-id"};
const item=(n:number):ArchiveItem=>({occurrenceId:`claude:view-id:g:${n*10}:0`,sourceStart:String(n*10),sourceEnd:String(n*10+10),slot:0,kind:n===0?"toolResult":n===1?"question":"assistant",timestamp:null,text:n===0?"result without start":n===1?"historical question":`paragraph ${n}`,bodyRef:null,callId:null,tool:null,target:null,aliases:[]});
const page=(from=0,to=500):TranscriptPage=>({readerId:"view-reader",sourceGeneration:"g",snapshotEnd:"5000",items:Array.from({length:to-from},(_,i)=>item(i+from)),olderCursor:null,newerCursor:"tail",latestCursor:"latest",scanContinuation:null,reachedStart:true,reachedFence:true,diagnostics:[]});
beforeEach(()=>{vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT",true);host=document.createElement("div");document.body.append(host);root=createRoot(host);mocks.invoke.mockReset();mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?page():c==="refresh_transcript_history_tail"?{...page(),items:[]}:c==="read_transcript_history_page"?page():null);});
afterEach(async()=>{await act(async()=>root.unmount());reader?.dispose();reader=null;host.remove();useSessionAttentionStore.setState({ seatBySession: {} });vi.unstubAllGlobals();});
async function render(){await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor}/>);await new Promise(r=>setTimeout(r,10));});}
describe("shared read-only archive view",()=>{
  it.each(["latest", "sent", "echo"] as const)("keeps a reading column current without moving it until %s", async action => {
    vi.useFakeTimers();
    const codex = { ...descriptor, expectedAgentKind: "codex" as const, ptySessionId: "column-" + action };
    const session = codex.ptySessionId;
    let end = 14;
    const batch = (from: number) => {
      // Each measured row is a separate finished reply, including newly polled rows.
      const window = page(from, end);
      return { ...window, items: window.items.map(row => ({ ...row, turnEnd: true })),
        snapshotEnd: String(end * 10), newerCursor: "tail-" + end, latestCursor: "latest-" + end };
    };
    mocks.invoke.mockImplementation(async (command: string, args: { afterCursor: string }) => {
      if (command === "open_transcript_history" || command === "read_transcript_history_page") return batch(2);
      if (command === "refresh_transcript_history_tail") return batch(Number(args.afterCursor.split("-")[1]));
      return { hasNewBytes: true };
    });
    const composer = useComposerStore.getState();
    try {
      reader = new TranscriptHistoryReader(codex);
      await act(async () => root.render(<ChatTranscript compact events={[]} sessionId={session} archiveDescriptor={codex} archiveReader={reader!} />));
      await act(async () => vi.advanceTimersByTimeAsync(5));
      const log = host.querySelector<HTMLElement>("[role=log]")!;
      expect(log.querySelectorAll("[data-archive-row]")).toHaveLength(12);
      const extent = () => reader!.snapshot.items.length * 80;
      let top = extent() - 240;
      Object.defineProperties(log, {
        clientHeight: { configurable: true, value: 240 },
        scrollHeight: { configurable: true, get: extent },
        scrollTop: { configurable: true, get: () => top, set: (y: number) => { top = Math.min(y, extent() - 240); } },
      });
      await act(async () => {
        log.dispatchEvent(new WheelEvent("wheel", { deltaY: -300, bubbles: true }));
        log.scrollTop = 240;
        log.dispatchEvent(new Event("scroll"));
      });
      expect(reader.snapshot.following).toBe(false);
      end++;
      await act(async () => vi.advanceTimersByTimeAsync(3100));
      expect(log.scrollTop).toBe(240);
      expect(reader.snapshot.newTail).toBe(true);
      const jumps = host.querySelector('.cmux-dashboard-chat-latest[data-following="false"]')!;
      expect(jumps.querySelector("[role=status]")?.textContent).toBe("新しい返答");
      expect(jumps.querySelector('button[aria-label="最新へ"] strong')?.textContent).toBe("新しい返答");
      if (action === "latest") {
        expect(reader.snapshot.items.map(row => row.text)).toEqual(page(2, 15).items.map(row => row.text));
        expect(log.scrollHeight).toBe(1040);
        for (let n = 0; n < 19; n++) {
          end++;
          await act(async () => vi.advanceTimersByTimeAsync(1500));
          expect(log.scrollTop).toBe(240);
        }
        expect(reader.snapshot.items.map(row => row.text)).toEqual(page(2, end).items.map(row => row.text));
        expect(log.scrollHeight).toBe(2560);
        expect(reader.snapshot.newerCursor).toBe("tail-34");
        expect(reader.snapshot.newTail).toBe(true);
        await act(async () => jumps.querySelector<HTMLButtonElement>('button[aria-label="最新へ"]')!.click());
      } else {
        await act(async () => {
          const failed = composer.addDashboardOptimisticMessage(session, "failed");
          composer.setDashboardOptimisticMessageState(session, failed, "failed");
          const other = composer.addDashboardOptimisticMessage("different", "other");
          composer.setDashboardOptimisticMessageState("different", other, "sent");
        });
        expect(log.scrollTop).toBe(240);
        await act(async () => {
          const id = composer.addDashboardOptimisticMessage(session, "my text");
          if (action === "sent") composer.setDashboardOptimisticMessageState(session, id, "sent");
          else composer.collapseDashboardOptimisticMessages(session, [{ text: "my text", occurredAt: Date.now() }]);
        });
      }
      expect(reader.snapshot.following).toBe(true);
      expect(reader.snapshot.newTail).toBe(false);
      expect(jumps.querySelectorAll("button")).toHaveLength(0);
      expect(jumps.querySelector("[role=status]")?.textContent).toBe("");
      expect(log.scrollTop).toBe(log.scrollHeight - log.clientHeight);
      end++;
      await act(async () => vi.advanceTimersByTimeAsync(1600));
      expect(reader.snapshot.items.at(-1)?.text).toBe("paragraph " + (end - 1));
      expect(log.scrollTop).toBe(log.scrollHeight - log.clientHeight);
    } finally {
      vi.useRealTimers();
      useComposerStore.setState({ dashboardOptimisticMessagesBySession: {}, dashboardSentAtBySession: {}, dashboardEchoesBySession: {} });
    }
  });

  const work = (n: number): ArchiveItem => ({ ...item(n), kind: "toolCall", text: `command ${n}`, callId: `call-${n}` });
  const said = (n: number, text: string): ArchiveItem => ({ ...item(n), kind: "user", text });
  const only = (items: ArchiveItem[], patch: Partial<TranscriptPage> = {}): TranscriptPage => ({ ...page(0, 0), items, ...patch });

  it("keeps what was said in a tab while a long reply adds tool calls alone", async () => {
    vi.useFakeTimers();
    let next = 1;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "open_transcript_history") return only([said(0, "long request")]);
      if (command !== "refresh_transcript_history_tail") return { hasNewBytes: false };
      const added = next > 6 ? [] : [work(next)];
      next++;
      return only(added, { newerCursor: "tail-" + next, snapshotEnd: String(5000 + next) });
    });
    try {
      await act(async () => root.render(
        <ColumnNavigation.Provider value={{ header: null }}>
          <ArchiveTranscript compact descriptor={{ ...descriptor, ptySessionId: "long-reply" }} />
        </ColumnNavigation.Provider>
      ));
      await act(async () => vi.advanceTimersByTimeAsync(12_000));
      expect(next).toBeGreaterThan(6);
      expect(host.textContent).toContain("long request");
      expect(host.querySelector('[data-dashboard-chat-empty="work"]')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("shows a work-only conversation and its clock after the newest page was evicted, then follows the first reply", async () => {
    vi.useFakeTimers();
    const last = ARCHIVE_WORK_PAGE_LIMIT;
    const end = (last + 1) * 100;
    const batch = (n: number) => only(Array.from({ length: 100 }, (_, i) => work(n * 100 + i)), {
      reachedStart: n === 0, reachedFence: n === last, snapshotEnd: String(end * 10),
      olderCursor: n ? "older-" + (n - 1) : null, newerCursor: n === last ? "tail" : "newer-" + (n + 1),
    });
    mocks.invoke.mockImplementation(async (command: string, args) => {
      if (command === "open_transcript_history") return batch(last);
      if (command === "read_transcript_history_page") return batch(Number(args.request.cursor.split("-")[1]));
      if (command === "refresh_transcript_history_tail") return only([{ ...item(end), text: "first reply" }],
        { snapshotEnd: String((end + 1) * 10), newerCursor: "next-tail", reachedStart: false });
      return { hasNewBytes: false };
    });
    const previous = useSessionAttentionStore.getState().seatBySession;
    try {
      const session = descriptor.ptySessionId;
      useSessionAttentionStore.setState({ seatBySession: {
        [session]: sampleSeat("working", { turn_active: true, turn_started_at: Date.now() - 21_000 }),
      } });
      reader = new TranscriptHistoryReader(descriptor);
      await act(async () => root.render(<ChatTranscript compact events={[]} sessionId={session}
        archiveDescriptor={descriptor} archiveReader={reader!} tail={<ConversationTail sessionId={session} agentKind="claude" />} />));
      await act(async () => vi.advanceTimersByTimeAsync(50));
      expect(host.querySelector('[data-dashboard-chat-empty="work"]')?.textContent).toBe("まだ返事はありません");
      expect(host.textContent).toContain("作業中 21秒");
      expect(reader.snapshot.pages.length).toBeLessThanOrEqual(ARCHIVE_WORK_PAGE_LIMIT);
      expect(reader.snapshot.following).toBe(true);
      await act(async () => vi.advanceTimersByTimeAsync(1600));
      expect(host.textContent).toContain("first reply");
      expect(host.querySelector('[data-dashboard-chat-empty="work"]')).toBeNull();
    } finally {
      vi.useRealTimers();
      useSessionAttentionStore.setState({ seatBySession: previous });
    }
  });

  it("reads back from a last page of tool calls alone and keeps following", async () => {
    vi.useFakeTimers();
    let replied = false;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "open_transcript_history") return only([work(5)], { olderCursor: "older-5", reachedStart: false });
      if (command === "read_transcript_history_page") {
        return only([said(0, "earlier request")], { newerCursor: "newer-1", reachedFence: false });
      }
      if (command !== "refresh_transcript_history_tail") return { hasNewBytes: false };
      const added = replied ? [] : [{ ...item(9), text: "final reply" }];
      replied = true;
      return only(added, { newerCursor: "tail-9", snapshotEnd: "5009" });
    });
    try {
      await act(async () => root.render(
        <ColumnNavigation.Provider value={{ header: null }}>
          <ArchiveTranscript compact descriptor={{ ...descriptor, ptySessionId: "tool-tail" }} />
        </ColumnNavigation.Provider>
      ));
      await act(async () => vi.advanceTimersByTimeAsync(20));
      expect(host.textContent).toContain("earlier request");
      await act(async () => vi.advanceTimersByTimeAsync(3100));
      expect(host.textContent).toContain("final reply");
      expect(mocks.invoke.mock.calls.filter(([command]) => command === "read_transcript_history_page")).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("extends only a dashboard history on an upward gesture, once per pending page", async () => {
    let finish!: (page: TranscriptPage) => void;
    const pending = new Promise<TranscriptPage>(resolve => { finish = resolve; });
    // A full viewport with the latest instruction loaded needs no initial backfill.
    const latest = page(8, 20);
    latest.items = latest.items.map((row, i) => i % 2 ? row : said(8 + i, `request ${i}`));
    mocks.invoke.mockImplementation(async (command: string) => command === "open_transcript_history"
      ? { ...latest, reachedStart: false, olderCursor: "previous" }
      : command === "read_transcript_history_page" ? pending : null);
    await act(async () => root.render(<ArchiveTranscript compact descriptor={descriptor} />));
    const log = host.querySelector<HTMLElement>("[role=log]")!;
    const reads = () => mocks.invoke.mock.calls.filter(([command]) => command === "read_transcript_history_page");
    const wheel = (deltaY: number, ctrlKey = false) => log.dispatchEvent(new WheelEvent("wheel", { deltaY, ctrlKey, bubbles: true }));
    expect(log.querySelectorAll("[data-archive-row]")).toHaveLength(12);
    expect(reads()).toHaveLength(0);
    await act(async () => { wheel(10); wheel(-10, true); });
    expect(reads()).toHaveLength(0);
    await act(async () => { wheel(-10); wheel(-10); });
    expect(reads().map(([, args]) => args.request.cursor)).toEqual(["previous"]);
    await act(async () => finish({ ...page(0,8), reachedFence: false }));
    await act(async () => { wheel(-10); });
    expect(reads()).toHaveLength(1);
    expect(host.querySelector("[data-following=false]")).not.toBeNull();
  });

  it("F-6 keeps the content anchor stable inside a padded archive log",async()=>{
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?page(0,20):null);
    await render();
    const log=host.querySelector<HTMLElement>("[role=log]")!;
    log.style.paddingTop="16px";
    Object.defineProperties(log,{scrollHeight:{configurable:true,value:1500},clientHeight:{configurable:true,value:200}});
    const original=HTMLElement.prototype.getBoundingClientRect;
    const rects=vi.spyOn(HTMLElement.prototype,"getBoundingClientRect").mockImplementation(function(this:HTMLElement){
      if(this===log)return {top:0,bottom:200,height:200,left:0,right:600,width:600,x:0,y:0,toJSON(){return {};}};
      if(this.dataset.archiveRow){
        const index=Number(this.dataset.archiveRow.split(":").at(-2))/10;
        const top=16+index*75-log.scrollTop;
        return {top,bottom:top+75,height:75,left:0,right:600,width:600,x:0,y:top,toJSON(){return {};}};
      }
      return original.call(this);
    });
    try {
      await act(async()=>{log.scrollTop=150;log.dispatchEvent(new Event("scroll",{bubbles:true}));});
      expect(log.scrollTop).toBe(150);
    } finally {rects.mockRestore();}
  });

  it("F-6 does not turn a programmatic jump into follow-latest on its scroll event",async()=>{
    const p=page(0,2);
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="read_transcript_history_page"?p:c==="refresh_transcript_history_tail"?{...p,items:[]}:null);
    reader=new TranscriptHistoryReader(descriptor);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} prepared={reader!} targetEventId={p.items[1].occurrenceId}/>);await new Promise(resolve=>setTimeout(resolve,25));});
    const log=host.querySelector<HTMLElement>("[role=log]")!;
    const destination=log.scrollTop;
    Object.defineProperties(log,{scrollHeight:{configurable:true,value:destination+100},clientHeight:{configurable:true,value:100}});
    expect(reader.snapshot.following).toBe(false);
    await act(async()=>log.dispatchEvent(new Event("scroll",{bubbles:true})));
    expect(reader.snapshot.following).toBe(false);
    await act(async()=>{log.scrollTop=0;log.dispatchEvent(new Event("scroll",{bubbles:true}));});
    await act(async()=>{log.scrollTop=destination;log.dispatchEvent(new Event("scroll",{bubbles:true}));});
    expect(reader.snapshot.following).toBe(true);
  });

  it("F-5 expires the jump color after 1.6 seconds without closing the revealed tool",async()=>{
    vi.useFakeTimers();
    try {
      const p=page(0,2);
      mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="read_transcript_history_page"?p:c==="refresh_transcript_history_tail"?{...p,items:[]}:c==="heartbeat_transcript_history"?{hasNewBytes:false}:null);
      await act(async()=>root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[0].occurrenceId} targetEventRequest={1}/>));
      await act(async()=>vi.advanceTimersByTimeAsync(30));
      expect(host.querySelector('[data-transcript-jump-active="true"]')?.getAttribute("data-archive-row")).toBe(p.items[0].occurrenceId);
      await act(async()=>vi.advanceTimersByTimeAsync(1599));
      expect(host.querySelector('[data-transcript-jump-active="true"]')).toBeNull();
      const tool=host.querySelector<HTMLDetailsElement>("details.cmux-archive-tool")!;
      expect(tool.open).toBe(true);
      await act(async()=>{tool.open=false;tool.dispatchEvent(new Event("toggle"));});
      await act(async()=>vi.advanceTimersByTimeAsync(10));
      await act(async()=>root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[0].occurrenceId} targetEventRequest={2}/>));
      await act(async()=>vi.advanceTimersByTimeAsync(30));
      expect(host.querySelector<HTMLDetailsElement>("details.cmux-archive-tool")?.open).toBe(true);
      expect(host.querySelector('[data-transcript-jump-active="true"]')).not.toBeNull();
    } finally {vi.useRealTimers();}
  });

  it.each(["hidden","inactive"])("F-5 clears the jump color when the column becomes %s",async(reason)=>{
    const p=page(0,2);
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="read_transcript_history_page"?p:c==="refresh_transcript_history_tail"?{...p,items:[]}:null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[0].occurrenceId}/>);await new Promise(resolve=>setTimeout(resolve,25));});
    expect(host.querySelector('[data-transcript-jump-active="true"]')).not.toBeNull();
    await act(async()=>root.render(<ArchiveTranscript descriptor={descriptor} visible={reason!=="hidden"} targetEventId={reason==="inactive"?null:p.items[0].occurrenceId}/>));
    expect(host.querySelector('[data-transcript-jump-active="true"]')).toBeNull();
    await act(async()=>root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[0].occurrenceId}/>));
    expect(host.querySelector('[data-transcript-jump-active="true"]')).toBeNull();
  });

  it("F-5 reveals tools without a lingering jump color under reduced motion",async()=>{
    vi.stubGlobal("matchMedia",vi.fn(()=>({matches:true,addEventListener:vi.fn(),removeEventListener:vi.fn()})));
    const p=page(0,1);
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="read_transcript_history_page"?p:c==="refresh_transcript_history_tail"?{...p,items:[]}:null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[0].occurrenceId}/>);await new Promise(resolve=>setTimeout(resolve,25));});
    expect(host.querySelector<HTMLDetailsElement>("details.cmux-archive-tool")?.open).toBe(true);
    expect(host.querySelector('[data-transcript-jump-active="true"]')).toBeNull();
  });

  it("F-6 exposes the logical predecessor even at the virtual window boundary",async()=>{
    await render();
    const log=host.querySelector<HTMLElement>("[role=log]")!;
    await act(async()=>{log.scrollTop=30000;log.dispatchEvent(new Event("scroll",{bubbles:true}));});
    const rows=[...host.querySelectorAll<HTMLElement>("[data-archive-row]")];
    expect(rows.length).toBeGreaterThan(0);
    const firstIndex=page().items.findIndex(item=>item.occurrenceId===rows[0].dataset.archiveRow);
    expect(firstIndex).toBeGreaterThan(0);
    for(const row of rows) {
      const index=page().items.findIndex(item=>item.occurrenceId===row.dataset.archiveRow);
      expect(row.dataset.prevKind).toBe(page().items[index-1]?.kind);
    }
    const short=page(0,2);
    await act(async()=>root.unmount());root=createRoot(host);
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?short:null);
    await render();
    expect(host.querySelector<HTMLElement>("[data-archive-row]")?.dataset.prevKind).toBeUndefined();
  });

  it("portals only compact actions and restores the standalone navigation without duplicates", async () => {
    const target = document.createElement("header");
    document.body.append(target);
    try {
      await act(async () => {
        root.render(<ColumnNavigation.Provider value={{ header: target }}>
          <ArchiveTranscript descriptor={descriptor} compact />
        </ColumnNavigation.Provider>);
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      expect(target.querySelectorAll(".cmux-archive-actions")).toHaveLength(1);
      expect(host.querySelector(".cmux-archive-actions")).toBeNull();
      expect([...target.querySelectorAll("button")].map(dashboardName))
        .toEqual(["最初へ", "前の指示へ", "次の指示へ"]);
      expect(host.querySelector('.cmux-dashboard-chat-latest button')).toBeNull();
      await act(async () => root.render(<ColumnNavigation.Provider value={null}>
        <ArchiveTranscript descriptor={descriptor} compact />
      </ColumnNavigation.Provider>));
      expect(target.children).toHaveLength(0);
      expect(host.querySelectorAll(".cmux-archive-actions")).toHaveLength(1);
      await act(async () => root.render(<ColumnNavigation.Provider value={{ header: target }}>
        <ArchiveTranscript descriptor={descriptor} />
      </ColumnNavigation.Provider>));
      expect(target.children).toHaveLength(0);
      expect([...host.querySelectorAll(".cmux-archive-actions button")].map(dashboardName)).toEqual(["最初へ", "最新へ"]);
      expect(host.querySelector(".cmux-dashboard-chat-latest")).toBeNull();
    } finally {
      target.remove();
    }
  });

  it("keeps dashboard conversation content without redundant visible labels",async()=>{
    const compactPage=page(0,2);
    compactPage.items[0]={...compactPage.items[0],kind:"user",text:"確認をお願いします",timestamp:Date.now()};
    compactPage.items[1]={...compactPage.items[1],kind:"assistant",text:"内容を確認しました",timestamp:Date.now()};
    mocks.invoke.mockImplementation(async(command:string)=>command==="open_transcript_history"||command==="read_transcript_history_page"?compactPage:null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} compact/>);await new Promise(resolve=>setTimeout(resolve,10));});
    expect(host.querySelectorAll(".cmux-dashboard-msg-who")).toHaveLength(0);
    expect(host.textContent).not.toMatch(/エージェント|会話の最初|読み込み済み|Shift\+ホイール/);
    expect(host.querySelector('[role="group"][aria-label="私"]')?.textContent).toBe("確認をお願いします");
    expect(host.querySelector('[role="group"][aria-label="エージェント"]')?.textContent).toContain("内容を確認しました");
    expect(host.querySelector('button[aria-label="最新へ"]')).toBeNull();
    expect(host.querySelector(".cmux-dashboard-chat-latest")).not.toBeNull();
    for(const label of ["最初へ","前の指示へ","次の指示へ"]){
      const button=host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
      expect(button?.textContent).toBe("");expect(button?.title).toBe(label);
    }
    expect(host.querySelector(".cmux-archive-nav")).toBeNull();
  });

  it("renders a bounded DOM with stable source occurrences and no PTY calls",async()=>{
    await act(async()=>{root.render(<StrictMode><ArchiveTranscript descriptor={descriptor}/></StrictMode>);await new Promise((r)=>setTimeout(r,10));});
    expect(host.querySelectorAll("[data-archive-row]").length).toBeLessThanOrEqual(120);expect(host.querySelectorAll("[data-archive-row]").length).toBeGreaterThan(0);expect(dashboardText(host)).toContain("端末の履歴は Shift+ホイール");
    expect(mocks.invoke.mock.calls.every(([c])=>String(c).includes("transcript_history"))).toBe(true);
  });
  it("shows independent tool results and historical questions as read-only content",async()=>{
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?page(0,2):null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor}/>);await new Promise((r)=>setTimeout(r,5));});
    expect(host.textContent).toContain("result without start");expect(host.textContent).toContain("ツール結果");expect(host.textContent).toContain("historical question");expect(dashboardText(host)).toContain("回答は端末で行います");expect(host.querySelector("textarea,input")).toBeNull();
  });
  it("keeps diagnostic records out of the conversation while preserving access to their source",async()=>{
    const p=page(0,4);
    p.items[0]={...p.items[0],kind:"user",text:"表示を直してください"};
    p.items[1]={...p.items[1],kind:"diagnostic",text:"未対応の記録（元の記録を表示できます）",bodyRef:"raw-body"};
    p.items[2]={...p.items[2],kind:"assistant",text:"会話本文を読みやすく直します。"};
    p.items[3]={...p.items[3],kind:"source",text:"大きい記録・読み取れない記録（元の記録を表示）",bodyRef:"raw-body-2"};
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?p:c==="read_transcript_history_body"?{text:"original record",cursor:null,sourceText:true}:null);
    await render();
    expect(host.textContent).toContain("表示を直してください");expect(host.textContent).toContain("会話本文を読みやすく直します。");
    expect(host.textContent).not.toContain("未対応の記録");expect(host.textContent).not.toContain("時刻不明");
    expect(host.querySelectorAll("[data-archive-row]")).toHaveLength(2);
    const details=[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>dashboardName(button)==="記録の詳細 2件")!;
    expect(details.getAttribute("aria-pressed")).toBe("false");await act(async()=>details.click());
    expect(host.querySelectorAll("[data-archive-row]")).toHaveLength(4);
    const source=[...host.querySelectorAll<HTMLButtonElement>("button")].find(button=>dashboardName(button)==="元の記録を表示")!;
    await act(async()=>{source.click();await Promise.resolve();});
    expect(host.querySelector(".cmux-archive-body")?.textContent).toContain("original record");
  });
  it("shows chat and a single activity indicator without tools in the dashboard archive", async () => {
    const p = page(0, 4);
    p.items[0] = { ...p.items[0], kind: "toolCall", target: "private target", text: "private input" };
    p.items[1] = { ...p.items[1], kind: "user", text: "質問" };
    p.items[2] = { ...p.items[2], kind: "toolResult", text: "private output" };
    p.items[3] = { ...p.items[3], kind: "assistant", text: "**回答**" };
    mocks.invoke.mockImplementation(async command => command === "open_transcript_history" ? p : null);
    const session = descriptor.ptySessionId;
    useSessionAttentionStore.setState({ seatBySession: { [session]: sampleSeat("working", { turn_active: true }) } });
    await act(async () => root.render(<ChatTranscript compact sessionId={session} archiveDescriptor={descriptor} events={[]}
      displayState="running" tail={<ConversationTail sessionId={session} agentKind="claude" />} />));
    expect(host.querySelectorAll("[data-archive-row]")).toHaveLength(2);
    expect(host.querySelector(".is-user")?.textContent).toBe("質問");
    expect(host.querySelector(".is-agent strong")?.textContent).toBe("回答");
    expect(host.textContent).not.toContain("private");
    expect(host.querySelectorAll(".cmux-dashboard-thinking")).toHaveLength(1);
    expect(host.querySelector('[role=log] > .cmux-conversation-tail:last-child .cmux-dashboard-thinking[role=status]')).not.toBeNull();
  });
  it("omits record details and the prompt to open them on the dashboard", async () => {
    const p = page(0, 1);
    p.items[0] = { ...p.items[0], kind: "diagnostic", text: "raw diagnostic" };
    mocks.invoke.mockImplementation(async command => command === "open_transcript_history" ? p : null);
    await act(async () => root.render(<ArchiveTranscript compact descriptor={descriptor} />));
    expect(dashboardText(host)).not.toContain("この範囲には表示できる会話本文がありません");
    expect(dashboardText(host)).not.toContain("記録の詳細");
    expect(host.querySelectorAll(".cmux-dashboard-chat-navigation button")).toHaveLength(3);
  });
  it("does not pretend a diagnostic-only page is an empty conversation",async()=>{
    const p=page(0,1);p.items[0]={...p.items[0],kind:"diagnostic",text:"未対応の記録（元の記録を表示できます）",bodyRef:"raw-body"};
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?p:null);
    await render();expect(dashboardText(host)).toContain("この範囲には表示できる会話本文がありません");
    expect(host.textContent).toContain("記録の詳細 1件");expect(host.textContent).not.toContain("時刻不明");
  });
  it("collapses tool input and output without hiding the recorded question",async()=>{
    const p=page(0,3);p.items[0]={...p.items[0],kind:"toolCall",tool:"Read",target:"src/example.ts",text:'{"file_path":"src/example.ts"}'};
    p.items[1]={...p.items[1],kind:"toolResult",text:"読み取った内容"};
    p.items[2]={...p.items[2],kind:"question",text:"この方針で進めますか？"};
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?p:null);
    await render();const tools=[...host.querySelectorAll<HTMLDetailsElement>("details.cmux-archive-tool")];
    expect(tools).toHaveLength(2);expect(tools.every(tool=>!tool.open)).toBe(true);
    expect(tools[0].querySelector("summary")?.textContent).toContain("Read");
    expect(tools[0].querySelector("summary")?.textContent).toContain("src/example.ts");
    expect(tools[1].querySelector("summary")?.textContent).toContain("ツール結果");
    expect(host.textContent).toContain("この方針で進めますか？");
    expect(host.textContent).not.toContain("時刻不明");
  });
  it("reveals a diagnostic source explicitly targeted by its stable occurrence",async()=>{
    const p=page(0,2);p.items[1]={...p.items[1],kind:"diagnostic",text:"unclassified record",bodyRef:"raw-body"};
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="read_transcript_history_page"?p:c==="refresh_transcript_history_tail"?{...p,items:[]}:null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[1].occurrenceId}/>);await new Promise(resolve=>setTimeout(resolve,25));});
    expect(host.querySelector(`[data-archive-row="${p.items[1].occurrenceId}"]`)).not.toBeNull();
    expect(host.textContent).toContain("unclassified record");
  });
  it("opens a targeted tool result while leaving unrelated tools collapsed",async()=>{
    const p=page(0,2);p.items[1]={...p.items[1],kind:"toolResult",text:"target result"};
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="read_transcript_history_page"?p:c==="refresh_transcript_history_tail"?{...p,items:[]}:null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[1].occurrenceId}/>);await new Promise(resolve=>setTimeout(resolve,25));});
    const tools=[...host.querySelectorAll<HTMLDetailsElement>("details.cmux-archive-tool")];
    expect(tools).toHaveLength(2);expect(tools[0].open).toBe(false);expect(tools[1].open).toBe(true);
  });
  it("reopens a tool after it was closed and the same target is requested again",async()=>{
    const p=page(0,1);mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="read_transcript_history_page"?p:c==="refresh_transcript_history_tail"?{...p,items:[]}:null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[0].occurrenceId} targetEventRequest={1}/>);await new Promise(resolve=>setTimeout(resolve,25));});
    const tool=host.querySelector<HTMLDetailsElement>("details.cmux-archive-tool")!;
    expect(tool.open).toBe(true);await act(async()=>{tool.open=false;tool.dispatchEvent(new Event("toggle"));});
    expect(tool.open).toBe(false);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[0].occurrenceId} targetEventRequest={2}/>);await new Promise(resolve=>setTimeout(resolve,25));});
    expect(tool.open).toBe(true);
  });
  it("does not reopen a manually closed tool merely because text selection ends",async()=>{
    const p=page(0,2);mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="read_transcript_history_page"?p:c==="refresh_transcript_history_tail"?{...p,items:[]}:null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[0].occurrenceId} targetEventRequest={1}/>);await new Promise(resolve=>setTimeout(resolve,25));});
    const tool=host.querySelector<HTMLDetailsElement>("details.cmux-archive-tool")!;
    await act(async()=>{tool.open=false;tool.dispatchEvent(new Event("toggle"));});
    const range=document.createRange();range.selectNodeContents(host.querySelector("[data-archive-row]:last-of-type")??host.querySelector("[role=log]")!);
    await act(async()=>{window.getSelection()!.addRange(range);document.dispatchEvent(new Event("selectionchange"));});
    await act(async()=>{window.getSelection()!.removeAllRanges();document.dispatchEvent(new Event("selectionchange"));await Promise.resolve();});
    expect(tool.open).toBe(false);
  });
  it("preserves an expanded tool during selection when a different target arrives",async()=>{
    const p=page(0,2);p.items[1]={...p.items[1],kind:"toolResult",text:"next result"};
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"||c==="read_transcript_history_page"?p:c==="refresh_transcript_history_tail"?{...p,items:[]}:null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[0].occurrenceId}/>);await new Promise(resolve=>setTimeout(resolve,25));});
    const tools=[...host.querySelectorAll<HTMLDetailsElement>("details.cmux-archive-tool")];
    const range=document.createRange();range.selectNodeContents(tools[0].querySelector(".cmux-archive-tool-content")!);
    await act(async()=>{window.getSelection()!.addRange(range);document.dispatchEvent(new Event("selectionchange"));});
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={p.items[1].occurrenceId}/>);await new Promise(resolve=>setTimeout(resolve,10));});
    expect(tools[0].open).toBe(true);expect(tools[1].open).toBe(false);
    await act(async()=>{window.getSelection()!.removeAllRanges();document.dispatchEvent(new Event("selectionchange"));await new Promise(resolve=>setTimeout(resolve,25));});
    expect(tools[1].open).toBe(true);
  });
  it("retains the old source and provides an explicit current conversation action",async()=>{
    reader=new TranscriptHistoryReader(descriptor);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} prepared={reader!}/>);await new Promise((r)=>setTimeout(r,5));});
    await act(async()=>{reader!.freeze();root.render(<ArchiveTranscript descriptor={{...descriptor,expectedAgentSessionId:"next"}} prepared={reader!}/>);});
    expect(dashboardText(host)).toContain("以前の会話を表示しています");expect(dashboardText(host)).toContain("現在の会話を開く");expect(reader.snapshot.descriptor.expectedAgentSessionId).toBe("view-id");
  });
  it("mounts and jumps to an offscreen source occurrence after asynchronous page work",async()=>{
    const target="claude:view-id:g:4990:0";
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor} targetEventId={target} targetEventRequest={1}/>);await new Promise((r)=>setTimeout(r,20));});
    await act(async()=>{await new Promise((r)=>setTimeout(r,20));});
    expect(host.querySelector(`[data-archive-row="${target}"]`)).not.toBeNull();expect(host.textContent).not.toContain("指定した発言は記録に見つかりませんでした");
  });
  it("does not open an extra body window while text selection pins its rows",async()=>{
    const p=page(0,2);p.items[0]={...p.items[0],bodyRef:"body"};mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?p:c==="read_transcript_history_body"?{text:"x".repeat(32768),cursor:null,sourceText:false}:null);
    await act(async()=>{root.render(<ArchiveTranscript descriptor={descriptor}/>);await new Promise((r)=>setTimeout(r,10));});
    const range=document.createRange();range.selectNodeContents(host.querySelector("[data-archive-row]")!);
    await act(async()=>{window.getSelection()!.addRange(range);document.dispatchEvent(new Event("selectionchange"));});
    const button=Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((b)=>dashboardName(b)==="本文の続きを表示")!;expect(button.disabled).toBe(true);button.click();expect(host.querySelector("[aria-label='会話の本文']")).toBeNull();
    await act(async()=>{window.getSelection()!.removeAllRanges();document.dispatchEvent(new Event("selectionchange"));});
    await act(async()=>{button.click();await Promise.resolve();});
    expect(host.querySelectorAll("[data-archive-row], [data-archive-body-block]").length).toBeLessThanOrEqual(120);
  });

  it("R12 jumps a fully loaded short conversation from the bottom to its first row",async()=>{
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?page(0,20):null);
    await render();const log=host.querySelector<HTMLElement>("[role=log]")!;
    log.scrollTop=500;await act(async()=>log.dispatchEvent(new Event("scroll",{bubbles:true})));
    const first=[...host.querySelectorAll<HTMLButtonElement>("button")].find(b=>dashboardName(b)==="最初へ")!;
    expect(first.disabled).toBe(false);await act(async()=>first.click());expect(log.scrollTop).toBe(0);
  });
  it.each(["permissionDenied","recordMissing","readerBusy"])("R11 distinguishes %s from an empty archive and exposes retry",async(reason)=>{
    mocks.invoke.mockImplementation(async(c:string)=>{if(c==="open_transcript_history")throw reason;return null;});
    await render();const empty=host.querySelector<HTMLElement>("[data-dashboard-chat-empty]");
    expect(empty?.dataset.dashboardChatEmpty).toBe("unavailable");expect(dashboardText(empty)).toContain("会話の記録を読み込めていません");expect(dashboardText(empty)).toContain("履歴を読み取れません");
    expect([...host.querySelectorAll("button")].some(b=>dashboardName(b)==="もう一度開く")).toBe(true);
  });
  it("R11 keeps an unlinked mapping unavailable without opening a lease",async()=>{
    await act(async()=>root.render(<ArchiveTranscript descriptor={null}/>));
    const empty=host.querySelector<HTMLElement>("[data-dashboard-chat-empty]");
    expect(empty?.dataset.dashboardChatEmpty).toBe("unavailable");expect(dashboardText(empty)).toContain("会話の記録を読み込めていません");expect(dashboardText(empty)).toContain("履歴を読み取れません");expect(mocks.invoke).not.toHaveBeenCalled();
  });
  it("R11 preserves the empty-state marker for a successfully read empty archive",async()=>{
    mocks.invoke.mockImplementation(async(c:string)=>c==="open_transcript_history"?page(0,0):null);
    await render();expect(host.querySelector<HTMLElement>("[data-dashboard-chat-empty]")?.dataset.dashboardChatEmpty).toBe("empty");
    expect(host.querySelector("[data-dashboard-chat-empty]")?.textContent).toBe("");
    expect(host.textContent).not.toContain("指示はまだありません");
  });

  function expectEmptyStatus(state: "loading" | "unavailable") {
    const empty = host.querySelector(`[role=log] > .cmux-dashboard-chat-empty[data-dashboard-chat-empty="${state}"]`)!;
    const unread = host.querySelector(".cmux-dashboard-chat-latest .cmux-dashboard-sr-only");
    // The separate live region for new replies must stay silent during startup.
    expect(unread?.textContent).toBe("");
    expect([...host.querySelectorAll("[role=status]")]).toEqual([empty, unread]);
    expect(host.querySelector(".cmux-conversation-notice")).toBeNull();
    return empty;
  }

  it("shows one preparation status while a dashboard mapping is not ready, with a deadline", async () => {
    vi.useFakeTimers();
    try {
      await act(async () => root.render(<ArchiveTranscript descriptor={null} compact preparationDeadline={Date.now() + 30_000} />));
      const empty = host.querySelector<HTMLElement>("[data-dashboard-chat-empty]")!;
      expect(empty.dataset.dashboardChatEmpty).toBe("loading");
      expect(empty.textContent).toBe("");
      expect(empty.getAttribute("aria-busy")).toBe("true");
      expect(host.querySelectorAll("[role=status]")).toHaveLength(1);
      expect(host.textContent).not.toContain("読み込めていません");
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(host.querySelector<HTMLElement>("[data-dashboard-chat-empty]")?.dataset.dashboardChatEmpty).toBe("unavailable");
      expect(mocks.invoke).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("retries an unwritten conversation without flashing errors and displays the first answer", async () => {
    vi.useFakeTimers();
    let attempts = 0;
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "open_transcript_history") {
        if (++attempts === 1) throw "recordMissing";
        return page(2, 3);
      }
      return null;
    });
    try {
      await act(async () => root.render(<ArchiveTranscript descriptor={descriptor} compact preparationDeadline={Date.now() + 30_000} />));
      expect(host.textContent).not.toContain("会話を準備しています…");
      expect(host.querySelector("[data-dashboard-chat-empty=loading] svg")).not.toBeNull();
      expectEmptyStatus("loading");
      expect([...host.querySelectorAll("button")].map(dashboardName)).not.toContain("もう一度開く");
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(attempts).toBe(2);
      expect(host.textContent).toContain("paragraph 2");
      expect(host.querySelector("[data-dashboard-chat-empty=loading]")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("moves from mapping preparation to the actual transcript without leaving startup messages", async () => {
    const deadline = Date.now() + 30_000;
    await act(async () => root.render(<ArchiveTranscript descriptor={null} compact preparationDeadline={deadline} />));
    expect(host.querySelector("[data-dashboard-chat-empty=loading]")).not.toBeNull();
    await act(async () => {
      root.render(<ArchiveTranscript descriptor={descriptor} compact preparationDeadline={deadline} />);
      await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(host.textContent).toContain("paragraph 499");
    expect(host.querySelector("[data-dashboard-chat-empty]")).toBeNull();
    expect(host.textContent).not.toContain("会話を準備しています");
  });

  it("keeps the same grace deadline across loading retries in a dashboard", async () => {
    vi.useFakeTimers();
    mocks.invoke.mockImplementation(async (command: string) => { if (command === "open_transcript_history") throw "recordMissing"; return null; });
    try {
      await act(async () => root.render(<ArchiveTranscript descriptor={descriptor} compact preparationDeadline={Date.now() + 30_000} />));
      for (let attempt = 0; attempt < 4; attempt++) await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(mocks.invoke.mock.calls.filter(([command]) => command === "open_transcript_history")).toHaveLength(3);
      await act(async () => vi.advanceTimersByTimeAsync(24_000));
      expect(host.querySelector<HTMLElement>("[data-dashboard-chat-empty]")?.dataset.dashboardChatEmpty).toBe("unavailable");
    } finally { vi.useRealTimers(); }
  });

  it("ends the preparation label at the original deadline and continues bounded retries", async () => {
    vi.useFakeTimers();
    mocks.invoke.mockImplementation(async (command: string) => { if (command === "open_transcript_history") throw "recordMissing"; return null; });
    try {
      await act(async () => root.render(<ArchiveTranscript descriptor={descriptor} compact preparationDeadline={Date.now() + 30_000} />));
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(host.querySelector<HTMLElement>("[data-dashboard-chat-empty]")?.dataset.dashboardChatEmpty).toBe("unavailable");
      expect(host.textContent).not.toContain("会話を準備しています");
      const attempts = mocks.invoke.mock.calls.filter(([command]) => command === "open_transcript_history").length;
      // Attempts start at 0, 1.5, 4.5, ... seconds. The 30s label deadline must not reset that clock.
      expect(attempts).toBe(11);
      for (const n of [1, 2]) {
        await act(async () => vi.advanceTimersByTimeAsync(n === 1 ? 1499 : 2999));
        expect(mocks.invoke.mock.calls.filter(([command]) => command === "open_transcript_history")).toHaveLength(attempts + n - 1);
        await act(async () => vi.advanceTimersByTimeAsync(1));
        expect(mocks.invoke.mock.calls.filter(([command]) => command === "open_transcript_history")).toHaveLength(attempts + n);
      }
      const unavailable = expectEmptyStatus("unavailable");
      expect(unavailable.querySelector("span")?.textContent).toBe("この会話の記録はまだ見つかりません");
      expect([...unavailable.querySelectorAll("button")].map(dashboardName)).toEqual(["もう一度開く"]);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ["permissionDenied", "この会話の記録を読み取れません"],
    ["identityMismatch", "この会話の記録だと確認できませんでした"],
    ["ambiguousSource", "同じ会話の記録が複数あり、開けません"],
  ])("shows a real dashboard read failure immediately: %s", async (reason, message) => {
    mocks.invoke.mockImplementation(async (command: string) => { if (command === "open_transcript_history") throw reason; return null; });
    await act(async () => { root.render(<ArchiveTranscript descriptor={descriptor} compact preparationDeadline={Date.now() + 30_000} />); await new Promise(resolve => setTimeout(resolve, 10)); });
    const unavailable = expectEmptyStatus("unavailable");
    expect(unavailable.querySelector("span")?.textContent).toBe(message);
    expect([...unavailable.querySelectorAll("button")].map(dashboardName)).toEqual(["もう一度開く"]);
    expect(host.textContent).not.toContain("会話を準備しています");
  });

  it("does not extend the startup deadline when mapping arrives late or the view remounts", async () => {
    vi.useFakeTimers();
    const deadline = Date.now() + 30_000;
    mocks.invoke.mockImplementation(async (command: string) => { if (command === "open_transcript_history") throw "recordMissing"; return null; });
    try {
      await act(async () => root.render(<ArchiveTranscript descriptor={null} compact preparationDeadline={deadline} />));
      await act(async () => vi.advanceTimersByTimeAsync(28_000));
      await act(async () => root.render(<ArchiveTranscript descriptor={descriptor} compact preparationDeadline={deadline} />));
      expect(host.querySelector("[data-dashboard-chat-empty=loading]")).not.toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(host.querySelector("[data-dashboard-chat-empty=unavailable]")).not.toBeNull();
      await act(async () => root.render(null));
      await act(async () => root.render(<ArchiveTranscript descriptor={descriptor} compact preparationDeadline={deadline} />));
      expect(host.querySelector("[data-dashboard-chat-empty=unavailable]")).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("keeps an incomplete initial record in one loading state even with a source generation", async () => {
    vi.useFakeTimers();
    const incomplete = { ...page(0, 0), scanContinuation: "initial-pending", newerCursor: null, latestCursor: null, reachedStart: false, reachedFence: false,
      diagnostics: [{ reason: "incompleteRecord", sourceStart: "0", sourceEnd: "0" }] };
    mocks.invoke.mockImplementation(async (command: string) => command === "open_transcript_history" ? incomplete
      : command === "read_transcript_history_page" ? page(2, 3)
      : command === "heartbeat_transcript_history" ? { hasNewBytes: false }
      : command === "refresh_transcript_history_tail" ? page(0, 0) : null);
    try {
      await act(async () => root.render(<ArchiveTranscript descriptor={descriptor} compact preparationDeadline={Date.now() + 30_000} />));
      expect(host.querySelector("[data-dashboard-chat-empty=loading]")).not.toBeNull();
      expect(host.textContent).not.toContain("メッセージを送ると");
      expect(expectEmptyStatus("loading").getAttribute("aria-busy")).toBe("true");
      expect(host.querySelector(".cmux-archive-pending")).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(1500));
      expect(host.textContent).toContain("paragraph 2");
      expect(host.querySelector("[data-dashboard-chat-empty]")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("does not call an old missing conversation a fresh startup", async () => {
    mocks.invoke.mockImplementation(async (command: string) => { if (command === "open_transcript_history") throw "recordMissing"; return null; });
    await act(async () => { root.render(<ArchiveTranscript descriptor={descriptor} compact preparationDeadline={Date.now() - 1} />); await new Promise(resolve => setTimeout(resolve, 10)); });
    expect(host.querySelector("[data-dashboard-chat-empty=unavailable]")).not.toBeNull();
    expect(host.textContent).not.toContain("会話を準備しています");
  });

});
