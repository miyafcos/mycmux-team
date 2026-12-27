// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TranscriptDescriptor, TranscriptPage } from "../../src/lib/livebrief";
import { ArchiveTranscript } from "../../src/components/dashboard/ArchiveTranscript";
import { useArchiveDescriptor } from "../../src/components/dashboard/useTranscriptHistory";
import { TranscriptHistoryReader } from "../../src/stores/transcriptHistoryStore";
import { useComposerStore } from "../../src/stores/composerStore";

const api = vi.hoisted(() => ({ invoke: vi.fn(), mappings: vi.fn() }));
vi.mock("@tauri-apps/api/core", async original => ({ ...await original<typeof import("@tauri-apps/api/core")>(), invoke: api.invoke }));
vi.mock("../../src/lib/ipc", async original => ({ ...await original<typeof import("../../src/lib/ipc")>(), readAgentSessionMappings: api.mappings }));

const d: TranscriptDescriptor = { tabId: "demo", ptySessionId: "demo-pty", expectedAgentKind: "claude", expectedAgentSessionId: "first" };
function page(n: number, patch: Partial<TranscriptPage> = {}): TranscriptPage {
  return { readerId: "test", sourceGeneration: "g", snapshotEnd: String(n + 1),
    items: [{ occurrenceId: `lease-${count}-id-${n}`, sourceStart: String(n), sourceEnd: String(n + 1), slot: 0, kind: "assistant",
      timestamp: null, text: "回答" + n, bodyRef: null, callId: null, tool: null, target: null, aliases: [] }],
    olderCursor: null, newerCursor: "next-" + n, latestCursor: "end-" + n, scanContinuation: null,
    reachedStart: true, reachedFence: true, diagnostics: [], ...patch };
}
let host: HTMLDivElement, root: Root, reader: TranscriptHistoryReader | undefined;
let open: () => TranscriptPage | Promise<TranscriptPage>;
let tail: () => TranscriptPage | Promise<TranscriptPage>;
let current: string;
let count: number;
function Bound({ tabId = d.tabId }: { tabId?: string }) {
  const descriptor = useArchiveDescriptor(d.ptySessionId, tabId);
  return <ArchiveTranscript compact descriptor={descriptor} />;
}
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const start = async () => { reader = new TranscriptHistoryReader(d); await advance(1); return reader; };
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  count = 0; current = "first";
  open = () => page(current === "first" ? 1 : 7);
  tail = () => page(2);
  api.mappings.mockReset().mockImplementation(async () => ({ "demo-pty": { agent_kind: "claude", session_id: current } }));
  api.invoke.mockReset().mockImplementation(async (name: string) => {
    if (name === "open_transcript_history") { count++; return open(); }
    if (name === "refresh_transcript_history_tail") return tail();
    if (name === "read_transcript_history_page") return page(3);
    if (name === "heartbeat_transcript_history") return { hasNewBytes: false };
    return null;
  });
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove();
  reader?.dispose(); reader = undefined;
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

it("keeps trying after the preparation deadline, pauses while hidden, and opens the first record within 5 s", async () => {
  open = () => { throw "recordMissing"; };
  await act(async () => root.render(<ArchiveTranscript compact descriptor={d} preparationDeadline={Date.now() + 30_000} />));
  await advance(40_000);
  const before = count;
  await act(async () => root.render(<ArchiveTranscript compact descriptor={d} visible={false} />));
  await advance(125_000);
  expect(count).toBe(before);
  open = () => page(4);
  await act(async () => root.render(<ArchiveTranscript compact descriptor={d} />));
  await advance(5000);
  expect(host.textContent).toContain("回答4");
});

it("opens the first record when every mapping takes five seconds", async () => {
  api.mappings.mockImplementation(() => new Promise(resolve => {
    setTimeout(() => resolve({ "demo-pty": { agent_kind: "claude", session_id: current } }), 5000);
  }));
  await act(async () => root.render(<Bound />));
  await advance(5000);
  expect(api.mappings).toHaveBeenCalledTimes(2);
  expect(count).toBe(1);
  expect(host.textContent).toContain("回答1");
});

it("bounds stalled mapping requests and polls again when a slot opens", async () => {
  let finish!: (value: unknown) => void;
  api.mappings.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementation(() => new Promise(() => {}));
  await act(async () => root.render(<Bound />));
  await advance(60_000);
  expect(api.mappings).toHaveBeenCalledTimes(2);
  await act(async () => finish({ "demo-pty": { agent_kind: "claude", session_id: "first" } }));
  expect(count).toBe(1);
  current = "second";
  api.mappings.mockResolvedValue({ "demo-pty": { agent_kind: "claude", session_id: current } });
  await advance(5000);
  expect(host.textContent).toContain("回答7");
});

it.each(["changed", "missing"])("ignores a late mapping after a newer %s binding", async outcome => {
  let finish!: (value: unknown) => void;
  api.mappings.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => root.render(<Bound />));
  current = "second";
  if (outcome === "missing") api.mappings.mockResolvedValueOnce({});
  await advance(4500);
  await act(async () => finish({ "demo-pty": { agent_kind: "claude", session_id: "first" } }));
  expect(count).toBe(outcome === "missing" ? 0 : 1);
  if (outcome === "changed") expect(host.textContent).toContain("回答7");
});

it.each(["pageshow", "tab change"])("ignores a mapping issued before %s while the new poll is pending", async change => {
  let finish!: (value: unknown) => void;
  api.mappings.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(() => new Promise(() => {}));
  await act(async () => root.render(<Bound />));
  await act(async () => {
    if (change === "pageshow") window.dispatchEvent(new Event("pageshow"));
    else root.render(<Bound tabId="new-tab" />);
  });
  expect(api.mappings).toHaveBeenCalledTimes(2);
  await act(async () => finish({ "demo-pty": { agent_kind: "claude", session_id: "first" } }));
  expect(count).toBe(0);
});

it.each(["rejected", "absent"])("keeps a known binding through one %s mapping poll", async reason => {
  await act(async () => root.render(<Bound />));
  if (reason === "rejected") api.mappings.mockRejectedValueOnce(new Error("transient"));
  else api.mappings.mockResolvedValueOnce({});
  await advance(3100);
  tail = () => page(4);
  await advance(4900);
  expect(host.textContent).toContain("回答4");
  expect(count).toBe(1);
});

it("follows a new ID at the tail without clicking", async () => {
  await act(async () => root.render(<Bound />));
  current = "second"; await advance(3100);
  expect(host.textContent).toContain("回答7");
  expect(host.textContent).not.toContain("回答1");
});

it.each(["selection", "reading"])("holds the old rows during %s until the explicit switch", async mode => {
  const r = await start();
  await act(async () => root.render(<ArchiveTranscript compact prepared={r} descriptor={d} />));
  await act(async () => mode === "selection" ? r.setSelection(true) : r.setFollowing(false));
  current = "second";
  await act(async () => root.render(<ArchiveTranscript compact prepared={r} descriptor={{ ...d, expectedAgentSessionId: current }} />));
  await advance(5000);
  expect(host.textContent).toContain("新しい会話が始まっています");
  expect(host.textContent).toContain("回答1");
  await act(async () => { r.setSelection(false); host.querySelector<HTMLButtonElement>('[aria-label="現在の会話を開く"]')!.click(); });
  expect(host.textContent).toContain("回答7");
});

it.each(["cursorExpired", "readerClosed", "bindingChanged", "sourceChanged", "readError"])("reacquires the same exact descriptor after %s at the tail", async reason => {
  const r = await start();
  open = () => page(5);
  tail = () => { throw reason; };
  await advance(1500);
  tail = () => page(6);
  await advance(4800);
  expect(r.snapshot.status).toBe("ready");
  expect(r.snapshot.items.at(-1)?.text).toBe("回答6");
  expect(r.snapshot.following).toBe(true);
  expect(r.snapshot.loading).toBeNull();
});

it("does not lose the end when a hidden view interrupts a backlog", async () => {
  const r = await start();
  tail = () => { queueMicrotask(() => r.setVisible(false)); return page(2, { reachedFence: false }); };
  await advance(1500);
  tail = () => page(2, { reachedFence: false });
  r.setVisible(true); await advance(1800);
  expect(r.snapshot.items.at(-1)?.text).toBe("回答3");
  expect(r.snapshot.reachedFence).toBe(true);
});

it("resumes a half-drained tail after selection", async () => {
  const r = await start();
  tail = () => page(2, { reachedFence: false });
  const unsubscribe = r.subscribe(() => { if (!r.snapshot.reachedFence) r.setSelection(true); });
  await advance(1600);
  unsubscribe(); r.setSelection(false);
  await advance(2000);
  expect(r.snapshot.items.at(-1)?.text).toBe("回答3");
});

it("recovers if an empty refresh loses its next cursor", async () => {
  const r = await start();
  tail = () => page(1, { items: [], newerCursor: null });
  await advance(1600); tail = () => page(6); await advance(4500);
  expect(r.snapshot.items.at(-1)?.text).toBe("回答6");
});

it("does not abandon a failed initial scan or a busy lease", async () => {
  open = () => { throw "readerBusy"; };
  const r = await start(); await advance(15_000);
  open = () => page(5); await advance(5000);
  expect(r.snapshot.status).toBe("ready");
});

it("clears a stranded loading flag after a sleep and ignores the stale reply", async () => {
  let finish!: (page: TranscriptPage) => void;
  const r = await start();
  tail = () => new Promise(resolve => { finish = resolve; });
  await advance(1600);
  vi.setSystemTime(Date.now() + 60 * 60 * 1000);
  open = () => page(5); tail = () => page(6);
  await advance(4900); finish(page(9)); await advance(10);
  expect(r.snapshot.items.at(-1)?.text).toBe("回答6");
  expect(r.snapshot.loading).toBeNull();
});

it("does not heartbeat, refresh or reopen a hidden column even across the old keepalive period", async () => {
  const r = await start();
  r.setVisible(false); api.invoke.mockClear(); await advance(130_000);
  expect(api.invoke).not.toHaveBeenCalled();
  r.setVisible(true); await advance(1700);
  expect(r.snapshot.items.at(-1)?.text).toBe("回答2");
});

it("keeps following through five small pages even when the initial row still fits", async () => {
  const r = await start(); r.setAnchor(r.snapshot.items[0].occurrenceId);
  let n = 1; tail = () => page(++n);
  await advance(10_000);
  expect(r.snapshot.following).toBe(true);
  expect(r.snapshot.items.at(-1)?.text).toBe("回答7");
  expect(r.snapshot.pages.length).toBeLessThanOrEqual(5);
});

it("consumes just one matching optimistic message per recorded occurrence, even on replay", () => {
  const store = useComposerStore.getState();
  const id = "echo-test";
  store.addDashboardOptimisticMessage(id, "同じ文");
  store.addDashboardOptimisticMessage(id, "同じ文");
  const echo = { text: "同じ文", occurredAt: Date.now(), occurrenceId: "first" };
  store.collapseDashboardOptimisticMessages(id, [echo]);
  store.collapseDashboardOptimisticMessages(id, [echo]);
  expect(useComposerStore.getState().dashboardOptimisticMessagesBySession[id]).toHaveLength(1);
  store.collapseDashboardOptimisticMessages(id, [echo, { ...echo, occurrenceId: "second" }]);
  expect(useComposerStore.getState().dashboardOptimisticMessagesBySession[id]).toBeUndefined();
});

it("a failed initial continuation can reopen with a new reader", async () => {
  open = () => page(1, { scanContinuation: "scan", reachedFence: false, newerCursor: null });
  api.invoke.mockImplementationOnce(() => open()).mockRejectedValueOnce("cursorExpired");
  const r = await start();
  await advance(100);
  open = () => page(8);
  await advance(2000);
  expect(r.snapshot.status).toBe("ready");
  expect(r.snapshot.continuation).toBeNull();
  expect(r.snapshot.items.at(-1)?.text).toBe("回答8");
});

it("recovers on returning to the bottom after a hidden lease expired while reading", async () => {
  const r = await start();
  r.setFollowing(false); r.setVisible(false);
  await advance(20_000);
  r.setVisible(true);
  api.invoke.mockRejectedValueOnce("cursorExpired");
  await advance(1600);
  expect(r.snapshot.items[0].text).toBe("回答1");
  expect(count).toBe(1);
  r.setFollowing(true);
  await advance(4800);
  expect(r.snapshot.status).toBe("ready");
  expect(r.snapshot.items.at(-1)?.text).toBe("回答2");
});

it("follows across a visibility event and refuses a late pre-sleep mapping", async () => {
  let old!: (value: unknown) => void;
  api.mappings.mockImplementationOnce(() => new Promise(resolve => { old = resolve; }));
  await act(async () => root.render(<Bound />));
  current = "second";
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await advance(100);
  await act(async () => old({ "demo-pty": { agent_kind: "claude", session_id: "first" } }));
  expect(host.textContent).toContain("回答7");
  expect(count).toBe(1);
});

it("renews an initial page without a signed cursor and keeps the same selection pinned", async () => {
  open = () => page(1, { newerCursor: null });
  const r = await start();
  r.setSelection(true); open = () => page(5); tail = () => page(6);
  await advance(6000);
  expect(count).toBe(1);
  expect(r.snapshot.items.at(-1)?.text).toBe("回答1");
  r.setSelection(false);
  await advance(4900);
  expect(r.snapshot.items.map(item => item.text)).toEqual(["回答5", "回答6"]);
});

it("suspends a partial record until at least one reader is visible, including after a long sleep", async () => {
  open = () => page(1, { reachedFence: false, scanContinuation: "work",
    diagnostics: [{ reason: "incompleteRecord", sourceStart: "1", sourceEnd: "2" }] });
  const r = await start();
  r.setVisible(false);
  const before = api.invoke.mock.calls.length;
  await advance(90_000);
  expect(api.invoke.mock.calls).toHaveLength(before);
  r.setVisible(true);
  await advance(4_999);
  expect(r.snapshot.continuation).toBeNull();
  expect(r.snapshot.error).toBeNull();
  expect(r.snapshot.reachedFence).toBe(true);
  expect(r.snapshot.loading).toBeNull();
  expect(r.snapshot.items.some(item => item.occurrenceId === `lease-${count}-id-3`)).toBe(true);
});

it("keeps every previously displayed row through denied or failed reopens until the next success", async () => {
  const r = await start();
  const shown = r.snapshot.items;
  const blanks: number[] = [];
  const stop = r.subscribe(() => { if (!r.snapshot.items.length) blanks.push(count); });
  open = () => { throw "unlinked"; };
  tail = () => { throw "bindingChanged"; };
  await advance(14_000);
  expect(count).toBeGreaterThan(2);
  expect(r.snapshot.items).toBe(shown);
  expect(blanks).toEqual([]);
  open = () => page(7, { sourceGeneration: "new-lease" });
  tail = () => page(8, { sourceGeneration: "new-lease" });
  await advance(5200);
  expect(r.snapshot.items[0].text).toBe("回答7");
  expect(blanks).toEqual([]);
  current = "second";
  r.bind({ ...d, expectedAgentSessionId: current });
  expect(r.snapshot.items).toHaveLength(0);
  stop();
});

it("allows a slow initial scan and a slow tail to finish while the clock is running", async () => {
  open = () => new Promise(resolve => setTimeout(() => resolve(page(7)), 19_000));
  tail = () => new Promise(resolve => setTimeout(() => resolve(page(8)), 9_000));
  const r = await start();
  await advance(19_100);
  expect(count).toBe(1);
  expect(r.snapshot.items[0].text).toBe("回答7");
  await advance(10_000);
  expect(r.snapshot.items.at(-1)?.text).toBe("回答8");
  expect(count).toBe(1);
});

it("retains the reading anchor and renews signed page cursors after an expired lease", async () => {
  open = () => page(5, { readerId: "old", reachedStart: false, olderCursor: "old-older" });
  const r = await start();
  r.setFollowing(false); r.setAnchor(r.snapshot.items[0].occurrenceId);
  const renew = vi.fn();
  r.setBeforeMutation(renew);
  open = () => page(6, { readerId: "fresh", reachedStart: false, olderCursor: "fresh-older" });
  const requests: unknown[] = [];
  api.invoke.mockImplementation(async (name: string, args: any) => {
    if (name === "open_transcript_history") { count++; return open(); }
    if (name === "heartbeat_transcript_history" && args.readerId === "old") throw "cursorExpired";
    if (name === "heartbeat_transcript_history") return { hasNewBytes:false };
    if (name === "read_transcript_history_page") {
      requests.push(args.request.cursor);
      if (args.request.cursor === "fresh-older") return page(5, { readerId: "fresh", reachedStart:false, olderCursor:"next-older", reachedFence:false });
      if (args.request.cursor === "next-older") return page(4, { readerId: "fresh", reachedFence:false });
      throw "cursorExpired";
    }
    return null;
  });
  await advance(5200);
  expect(count).toBe(2);
  expect(r.snapshot.items.some(i => i.occurrenceId === "lease-2-id-5")).toBe(true);
  expect(renew).toHaveBeenCalledWith("lease-2-id-5");
  expect(r.snapshot.following).toBe(false);
  expect(r.snapshot.error).toBeNull();
  await r.load("older");
  expect(requests).toEqual(["fresh-older","next-older"]);
  expect(r.snapshot.items[0].text).toBe("回答4");
});

it("keeps the reading anchor when renewal first fails to find the record", async () => {
  const r = await start();
  r.setFollowing(false);
  r.setAnchor(r.snapshot.items[0].occurrenceId);
  open = () => { throw { code: "recordMissing" }; };
  r.report("cursorExpired");
  await advance(1600);
  expect(r.snapshot.items[0].occurrenceId).toBe("lease-1-id-1");
  expect(r.snapshot.error).toBe("recordMissing");
  open = () => page(1, { readerId: "replacement" });
  await advance(3100);
  expect(r.snapshot.readerId).toBe("replacement");
  expect(r.snapshot.items[0].occurrenceId).toBe("lease-3-id-1");
  expect(r.snapshot.following).toBe(false);
  expect(r.snapshot.error).toBeNull();
});

it.each(["rewritten", "other slot", "missing"])("returns to the latest page if the anchor is %s", async mode => {
  const r = await start();
  r.setFollowing(false);
  r.setAnchor(r.snapshot.items[0].occurrenceId);
  open = () => page(9, { reachedStart: false, olderCursor: "previous" });
  const previous = api.invoke.getMockImplementation()!;
  api.invoke.mockImplementation(async (cmd: string, args: unknown) => {
    if (cmd !== "read_transcript_history_page") return previous(cmd, args);
    const item = page(1).items[0];
    return page(1, { reachedFence: false, items: mode === "missing" ? [] : [
      { ...item, ...(mode === "other slot" ? { slot: 1 } : { text: "書き換え後" }) },
    ] });
  });
  r.report("cursorExpired");
  await advance(1600);
  expect(r.snapshot.status).toBe("ready");
  expect(r.snapshot.following).toBe(true);
  expect(r.snapshot.items[0].occurrenceId).toBe("lease-2-id-9");
  expect(r.snapshot.error).toBeNull();
});

it.each(["最新へ", "もう一度開く"])("%s recovers every frozen reason and opens only the latest verified binding", async label => {
  const r = await start();
  await act(async () => root.render(<ArchiveTranscript compact prepared={r} descriptor={d} />));
  const click = async (name = label) => {
    // In a compact view the reason and its button are one line of text, so the button has a name but no label.
    const button = [...host.querySelectorAll("button")].find(node => (node.getAttribute("aria-label") ?? node.textContent) === name);
    expect(button).toBeTruthy();
    expect(button!.disabled).toBe(false);
    await act(async () => { button!.click(); });
    await advance(1);
    expect(r.snapshot.status).toBe("ready");
    expect(r.snapshot.following).toBe(true);
    expect(r.snapshot.error).toBeNull();
  };
  for (const reason of ["bindingChanged", "sourceChanged", "readError", "readerClosed", "cursorExpired"]) {
    await act(async () => { r.setFollowing(false); r.freeze(reason); });
    const n = count + 1;
    open = () => page(n);
    await click();
    expect(r.snapshot.items[0].text).toBe("回答" + n);
  }
  await act(async () => r.setFollowing(false));
  for (const id of ["second", "third"]) {
    await act(async () => root.render(<ArchiveTranscript compact prepared={r} descriptor={{ ...d, expectedAgentSessionId: id }} />));
  }
  expect(r.snapshot.descriptor).toEqual(d);
  open = () => page(20);
  // Another conversation took over, so one button both reopens the record and switches to it.
  await click(label === "最新へ" ? label : "現在の会話を開く");
  expect(r.snapshot.descriptor.expectedAgentSessionId).toBe("third");
  expect(r.snapshot.items[0].text).toBe("回答20");
  expect(api.invoke.mock.calls.filter(([cmd]) => cmd === "open_transcript_history").at(-1)?.[1].request.expectedAgentSessionId).toBe("third");
});

it("keeps a historical reader alive for over ten hidden minutes and lets Latest work on return", async () => {
  open = () => page(5, { reachedStart:false, olderCursor:"old-older" });
  const r = await start();
  r.setFollowing(false); r.setAnchor(r.snapshot.items[0].occurrenceId); r.setVisible(false);
  api.invoke.mockClear();
  await advance(660_000);
  const calls = api.invoke.mock.calls.map(([name]) => name);
  expect(calls).toHaveLength(5);
  expect(calls.every(c => c === "heartbeat_transcript_history")).toBe(true);
  r.setVisible(true);
  await r.load("older");
  expect(r.snapshot.items[0].text).toBe("回答3");
  await r.latest();
  expect(r.snapshot.following).toBe(true);
  expect(r.snapshot.status).toBe("ready");
});

it("marks previous rows while a new agent has no mapping, then switches on verification", async () => {
  await act(async () => root.render(<Bound />));
  api.mappings.mockResolvedValue({});
  await advance(3100);
  expect(host.textContent).toContain("以前の会話");
  // The first reply of an exchange folds away once a later one has come.
  expect(host.textContent).toContain("回答2");
  current = "second";
  api.mappings.mockResolvedValue({ "demo-pty": {agent_kind:"codex",session_id:current} });
  await advance(3000);
  expect(host.textContent).not.toContain("以前の会話");
  expect(host.textContent).toContain("回答7");
});
