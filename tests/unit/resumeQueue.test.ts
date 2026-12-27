import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sampleSeat } from "../helpers/sampleSeat";
import { openResumeSessions, prepareResumeSessions } from "../../src/lib/resumeQueue";
import { resumeRows } from "../../src/lib/resumeSelection";
import { useResumeStore } from "../../src/stores/resumeStore";
import type { ResumeAction, ResumeTarget, WindowFragment } from "../../src/lib/ipc";

const api = vi.hoisted(() => ({
  resumeSessions: vi.fn(), resumeAction: vi.fn(), getWindowFragments: vi.fn(),
  dismissSeats: vi.fn(), getAvailableMemoryMiB: vi.fn(), isSessionAlive: vi.fn(),
  onSessionStatusChanged: vi.fn(), sendResumeMessage: vi.fn(),
}));
vi.mock("../../src/lib/ipc", () => api);
vi.mock("../../src/components/layout/socketCommands", () => api);
vi.mock("../../src/lib/tabDisplayLabel", () => ({ getTabConfigLabel: (tab: { label: string }) => tab.label }));
vi.mock("../../src/stores/toastStore", () => ({ useToastStore: { getState: () => ({ pushToast: vi.fn() }) } }));

function fragment(ids: string[], window_label = "main"): WindowFragment {
  return {
    window_label, active_workspace_id: window_label, active_tab_id: ids[0],
    workspaces: [{
      id: window_label, name: window_label,
      panes: [{ agent_id: "claude", active_tab_id: ids[0], label: null, tabs: ids.map((id) => ({
        tab_id: id, agent_id: "claude", session_id: "pty-" + id, agent_kind: "claude",
        agent_session_id: "talk-" + id, label: id, agent_account_id: "account-" + id,
      })) }],
    }],
  } as WindowFragment;
}
const panel = () => useResumeStore.getState().panel!;
const flush = () => vi.advanceTimersByTimeAsync(0);
const sent = () => api.sendResumeMessage.mock.calls.map(([target]) => target.agentSessionId);
const list = (targets: ResumeTarget[], times: Record<string, number> = {}) => ({
  rows: targets.map(({ agentSessionId }, index) => ({
    agentSessionId, at: times[agentSessionId] ?? index, state: "midway",
  })), pending: [],
});

describe("resuming an interrupted set of conversations", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    api.getWindowFragments.mockResolvedValue([]);
    api.onSessionStatusChanged.mockResolvedValue(vi.fn());
    api.resumeSessions.mockImplementation(async (targets) => list(targets));
    api.resumeAction.mockImplementation(async (a: ResumeAction) => ({
      sentAt: a.op === "begin" ? 17 : null, delivered: a.op === "verify",
    }));
    api.isSessionAlive.mockResolvedValue(false);
    api.getAvailableMemoryMiB.mockResolvedValue(2048);
    api.sendResumeMessage.mockResolvedValue({ result: "continued" });
  });
  afterEach(() => {
    useResumeStore.setState({ panel: null });
    vi.useRealTimers();
  });

  it("prepares before launch but displays only the tabs present after the layout decision, including peers", async () => {
    await prepareResumeSessions(fragment(["old"]).workspaces);
    expect(useResumeStore.getState().panel).toBeNull();
    api.getWindowFragments.mockResolvedValue([fragment(["peer"], "window2"), fragment(["obsolete"])]);
    await openResumeSessions(fragment(["restored"]));
    expect(panel().rows.map(r => r.tabId)).toEqual(["restored", "peer"]);
    panel().onContinue(["talk-peer"]);
    await flush();
    expect(api.sendResumeMessage).toHaveBeenCalledWith({
      agentSessionId: "talk-peer", tabId: "peer", sessionId: "pty-peer", kind: "claude", accountId: "account-peer",
    }, 17, expect.any(AbortSignal));
    expect(panel().rows[1].result).toBe("continued");
  });

  it("sends once per conversation, visible first, then newest first, with a pause between launches", async () => {
    await openResumeSessions(fragment(["a", "b", "c"]));
    const ids = ["talk-b", "talk-c", "talk-a", "talk-c"];
    panel().onContinue(ids);
    panel().onContinue(ids);
    await flush();
    expect(sent()).toEqual(["talk-a"]);
    expect(api.resumeAction.mock.calls[1][0]).toEqual({ op: "begin", id: "talk-a" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(["talk-a", "talk-c"]);
    const progress = panel().progress;
    expect(progress).toMatchObject({ kind: "sending", remainingIds: ["talk-b"] });
    if (progress?.kind === "sending") progress.onStop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(["talk-a", "talk-c"]);
  });

  it("moves straight to the next row after declining a draft", async () => {
    api.sendResumeMessage.mockResolvedValueOnce({ result: "notDelivered", reason: "端末に文があります。入力欄を確認してください。" });
    await openResumeSessions(fragment(["a", "b"]));
    panel().onContinue(["talk-a", "talk-b"]);
    await flush();
    expect(sent()).toEqual(["talk-a", "talk-b"]);
    expect(panel().rows.map(row => row.result)).toEqual(["notDelivered", "continued"]);
  });

  it("cancels the current startup and releases its reservation without starting the next row", async () => {
    api.sendResumeMessage.mockImplementationOnce((_target, _sentAt, signal?: AbortSignal) => new Promise(resolve => {
      signal?.addEventListener("abort", () => resolve({ result: "notDelivered" }));
    }));
    await openResumeSessions(fragment(["a", "b"]));
    panel().onContinue(["talk-a", "talk-b"]);
    await flush();
    const progress = panel().progress;
    expect(progress?.kind === "sending" && progress.onStop()).toBe("talk-a");
    await flush();
    expect(sent()).toEqual(["talk-a"]);
    expect(api.resumeAction).toHaveBeenCalledWith({ op: "finish", id: "talk-a", sentAt: 17, result: "notDelivered" });
    expect(panel().progress).toBeUndefined();
    expect(panel().rows[1].result).toBeUndefined();
  });

  it("finishes the current send and records its result when the panel is closed", async () => {
    let finish!: () => void;
    api.sendResumeMessage.mockImplementationOnce((_target, _sentAt, signal: AbortSignal) => new Promise(resolve => {
      finish = () => resolve({ result: signal.aborted ? "notDelivered" : "continued" });
    }));
    await openResumeSessions(fragment(["a", "b"]));
    panel().onContinue(["talk-a", "talk-b"]);
    await flush();
    const closing = panel();
    useResumeStore.setState({ panel: null });
    closing.onClose();
    finish();
    await vi.advanceTimersByTimeAsync(6000);
    expect(api.resumeAction).toHaveBeenCalledWith({ op: "close" });
    expect(api.resumeAction).toHaveBeenCalledWith({ op: "finish", id: "talk-a", sentAt: 17, result: "continued" });
    expect(sent()).toEqual(["talk-a"]);
    expect(useResumeStore.getState().panel).toBeNull();
  });

  it.each(["after Enter", "during verification"])("keeps checking the receipt when stopped %s", async when => {
    let delivered = false;
    api.resumeAction.mockImplementation(async (a: ResumeAction) => ({
      sentAt: a.op === "begin" ? 17 : null, delivered: a.op === "verify" && delivered,
    }));
    if (when === "after Enter") {
      api.sendResumeMessage.mockImplementationOnce((_target, _sentAt, signal: AbortSignal) => new Promise(resolve => {
        signal.addEventListener("abort", () => resolve({ result: "uncertain" }));
      }));
    }
    await openResumeSessions(fragment(["a", "b"]));
    panel().onContinue(["talk-a", "talk-b"]);
    await flush();
    const progress = panel().progress;
    expect(progress).not.toHaveProperty("stopping");
    expect(progress?.kind === "sending" && progress.onStop()).toBe("talk-a");
    expect(panel().progress).toMatchObject({ kind: "sending", stopping: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(panel().progress).toMatchObject({ kind: "sending", stopping: true });
    delivered = true;
    await vi.advanceTimersByTimeAsync(6000);
    expect(panel().rows.map(row => row.result)).toEqual(["continued", undefined]);
    expect(panel().progress).toBeUndefined();
    expect(api.resumeAction).toHaveBeenCalledWith({ op: "finish", id: "talk-a", sentAt: 17, result: "continued" });
    expect(sent()).toEqual(["talk-a"]);
  });

  it("distinguishes the in-flight request from unsent rows when stopped", async () => {
    let finish!: () => void;
    api.sendResumeMessage.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ result: "notDelivered" });
    }));
    await openResumeSessions(fragment(["a", "b"]));
    panel().onContinue(["talk-a", "talk-b"]);
    await flush();
    const progress = panel().progress;
    expect(progress?.kind === "sending" && progress.onStop()).toBe("talk-a");
    finish();
    await flush();
    expect(sent()).toEqual(["talk-a"]);
    expect(panel().progress).toBeUndefined();
    expect(panel().rows[0].result).toBe("notDelivered");
  });

  it("prioritizes a newer visible peer over the visible local tab and a newer hidden tab", async () => {
    api.getWindowFragments.mockResolvedValue([fragment(["peer"], "window2")]);
    api.resumeSessions.mockImplementation(async targets => list(targets, {
      "talk-local": 10, "talk-peer": 20, "talk-hidden": 30,
    }));
    await openResumeSessions(fragment(["local", "hidden"]));
    panel().onContinue(["talk-local", "talk-hidden", "talk-peer"]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent()).toEqual(["talk-peer", "talk-local", "talk-hidden"]);
  });

  it("stops even at the first launch and overrides memory for exactly one of 45 tabs", async () => {
    const ids = Array.from({ length: 45 }, (_, i) => String(i));
    api.getWindowFragments.mockResolvedValue([fragment(ids.slice(25), "peer")]);
    // Each window shows its first tab. The most recent conversation is hidden.
    api.resumeSessions.mockImplementation(async targets => list(targets, {
      "talk-0": 60, "talk-25": 50, "talk-44": 70,
    }));
    api.getAvailableMemoryMiB.mockResolvedValue(800);
    await openResumeSessions(fragment(ids.slice(0, 25)));
    panel().onContinue(ids.map(id => "talk-" + id));
    await flush();
    expect(sent()).toEqual([]);
    const pause = panel().progress;
    expect(pause?.kind).toBe("memory");
    expect(pause?.kind === "memory" && pause.remainingIds.slice(0, 3)).toEqual(["talk-0", "talk-25", "talk-44"]);
    if (pause?.kind === "memory") pause.onContinueOne(pause.remainingIds[0]);
    await flush();
    expect(sent()).toEqual(["talk-0"]);
    const rest = panel().progress;
    expect(rest?.kind === "memory" && rest.remainingIds.length).toBe(44);
  });

  it("does not stop a live agent, then stops before starting the next one below 2048 MiB", async () => {
    api.getAvailableMemoryMiB.mockResolvedValue(2047);
    api.isSessionAlive.mockResolvedValueOnce(true);
    await openResumeSessions(fragment(["a", "b"]));
    panel().onContinue(["talk-a", "talk-b"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(["talk-a"]);
    expect(panel().progress).toMatchObject({ kind: "memory", remainingIds: ["talk-b"] });
  });

  it("restores pending finished conversations on reload after the interruption was dismissed", async () => {
    const main = fragment(["cut", "a", "b"]);
    const rows = [
      { agentSessionId: "talk-cut", state: "midway", dismissed: true },
      { agentSessionId: "talk-a", state: "finished", result: "continued" },
      { agentSessionId: "talk-b", state: "finished" },
    ];
    api.resumeSessions.mockResolvedValueOnce({ rows, pending: ["talk-cut", "talk-a", "gone"] });
    await openResumeSessions(main);
    expect(useResumeStore.getState().panel).toBeNull();

    api.resumeSessions.mockResolvedValueOnce({ rows, pending: ["talk-b"] });
    await openResumeSessions(main);
    const progress = panel().progress;
    expect(progress).toMatchObject({ kind: "paused", remainingIds: ["talk-b"] });
    expect(sent()).toEqual([]);
    if (progress?.kind === "paused") progress.onResume();
    await flush();
    expect(sent()).toEqual(["talk-b"]);
  });

  it("restores the unsent count without resending or selecting an interrupted write", async () => {
    api.resumeSessions.mockResolvedValue({
      rows: [{ agentSessionId: "talk-a", state: "midway", result: "uncertain" },
        { agentSessionId: "talk-b", state: "midway" }], pending: ["talk-a", "talk-b"],
    });
    await openResumeSessions(fragment(["a", "b"]));
    expect(panel().progress).toMatchObject({ kind: "paused", remainingIds: ["talk-b"] });
    expect(sent()).toEqual([]);
  });

  it.each(["continued", "notDelivered", "uncertain"])(
    "selects a newly interrupted turn once the previous %s result has been cleared on restart", async result => {
      const tab = fragment(["a"]);
      const row = { agentSessionId: "talk-a", state: "midway" };
      api.resumeSessions.mockResolvedValueOnce({ rows: [{ ...row, result }], pending: [] });
      await openResumeSessions(tab);
      expect(resumeRows(panel().rows)[0].checked).toBe(false);
      panel().onClose();
      useResumeStore.setState({ panel: null });

      api.resumeSessions.mockResolvedValueOnce({ rows: [row], pending: [] });
      await openResumeSessions(tab);
      const [next] = resumeRows(panel().rows);
      expect(next).toMatchObject({ checked: true, selectable: true });
      expect(next.result).toBeUndefined();
      expect(sent()).toEqual([]);
      panel().onContinue([next.agentSessionId]);
      await flush();
      expect(sent()).toEqual(["talk-a"]);
    },
  );

  it("allows a manual restart of a lone stopped conversation", async () => {
    api.resumeSessions.mockResolvedValueOnce({
      rows: [{ agentSessionId: "talk-a", state: "stopped" }], pending: [],
    });
    await openResumeSessions(fragment(["a"]));
    expect(resumeRows(panel().rows)).toMatchObject([{ state: "stopped", selectable: true, checked: false }]);
    expect(sent()).toEqual([]);
    panel().onContinue(["talk-a"]);
    await flush();
    expect(sent()).toEqual(["talk-a"]);
  });

  it("opens for finished conversations only beside one that was cut off", async () => {
    const finished = { agentSessionId: "talk-a", state: "finished" };
    api.resumeSessions.mockResolvedValueOnce({ rows: [finished], pending: [] });
    await openResumeSessions(fragment(["a"]));
    expect(useResumeStore.getState().panel).toBeNull();
    api.resumeSessions.mockResolvedValueOnce({
      rows: [finished, { agentSessionId: "talk-b", state: "midway" }], pending: [],
    });
    await openResumeSessions(fragment(["a", "b"]));
    expect(resumeRows(panel().rows)).toMatchObject([
      { state: "midway", checked: true }, { state: "finished", selectable: true, checked: false },
    ]);
  });

  it("keeps missing records in the list without opening it unless a send is uncertain", async () => {
    const missing = { agentSessionId: "talk-a", state: "missing" };
    api.resumeSessions.mockResolvedValueOnce({ rows: [missing], pending: [] });
    await openResumeSessions(fragment(["a"]));
    expect(useResumeStore.getState().panel).toBeNull();
    api.resumeSessions.mockResolvedValueOnce({
      rows: [missing, { agentSessionId: "talk-b", state: "finished", result: "continued" }], pending: [],
    });
    await openResumeSessions(fragment(["a", "b"]));
    expect(useResumeStore.getState().panel).toBeNull();

    api.resumeSessions.mockResolvedValueOnce({
      rows: [missing, { agentSessionId: "talk-b", state: "midway" }], pending: [],
    });
    await openResumeSessions(fragment(["a", "b"]));
    expect(resumeRows(panel().rows)).toMatchObject([
      { state: "midway", checked: true }, { state: "missing", selectable: false, checked: false },
    ]);
    panel().onClose();
    useResumeStore.setState({ panel: null });

    api.resumeSessions.mockResolvedValueOnce({ rows: [{ ...missing, result: "uncertain" }], pending: [] });
    await openResumeSessions(fragment(["a"]));
    expect(resumeRows(panel().rows)[0]).toMatchObject({ result: "uncertain", selectable: false });
  });

  it("persists dismissal of an uncertain delivery and never queues it on reload", async () => {
    const tab = fragment(["a"]);
    const row = { agentSessionId: "talk-a", state: "midway", result: "uncertain" };
    api.resumeSessions.mockResolvedValueOnce({ rows: [row], pending: [] });
    api.dismissSeats.mockResolvedValue(undefined);
    await openResumeSessions(tab);
    panel().onDismiss("talk-a");
    await flush();
    expect(api.dismissSeats).toHaveBeenCalledExactlyOnceWith(["talk-a"]);
    expect(resumeRows(panel().rows)).toEqual([]);
    panel().onClose();
    useResumeStore.setState({ panel: null });
    api.resumeSessions.mockResolvedValueOnce({ rows: [{ ...row, dismissed: true }], pending: ["talk-a"] });
    await openResumeSessions(tab);
    expect(useResumeStore.getState().panel).toBeNull();
    expect(sent()).toEqual([]);
  });

  it("handles a new reply while open and rechecks a second conversation before sending", async () => {
    await openResumeSessions(fragment(["a", "b"]));
    api.onSessionStatusChanged.mock.calls[0][0]({
      session_id: "pty-a", status: { seat: sampleSeat("working") },
    });
    api.resumeAction.mockImplementation(async (a: ResumeAction) =>
      a.op === "begin" ? { reason: "もう動いています" } : {});
    panel().onContinue(["talk-a", "talk-b"]);
    await flush();
    expect(panel().rows.every(row => row.running)).toBe(true);
    expect(sent()).toEqual([]);
  });

  it("waits for a real request after a limit instead of treating queued notices as replies", async () => {
    api.resumeSessions.mockResolvedValue({
      rows: [{ agentSessionId: "talk-a", state: "limit" }], pending: [],
    });
    await openResumeSessions(fragment(["a"]));
    const report = api.onSessionStatusChanged.mock.calls[0][0];
    report({ session_id: "pty-a", status: { seat: sampleSeat("working") } });
    await flush();
    expect(panel().rows[0].running).toBeFalsy();
    api.resumeAction.mockResolvedValueOnce({ reason: "もう動いています" });
    report({ session_id: "pty-a", status: { seat: sampleSeat("working") } });
    await flush();
    expect(panel().rows[0].running).toBe(true);
    expect(sent()).toEqual([]);
  });

  it("updates an unknown Grok row only when the backend reports that it was cut off", async () => {
    const main = fragment(["g"]);
    main.workspaces[0].panes[0].tabs![0].agent_kind = "grok";
    api.resumeSessions.mockResolvedValue({ rows: [{ state: "unknown", agentSessionId: "talk-g" }], pending: [] });
    await openResumeSessions(main);
    expect(resumeRows(panel().rows)[0].checked).toBe(false);
    api.onSessionStatusChanged.mock.calls[0][0]({ session_id: "pty-g", status: { seat: sampleSeat("cut") } });
    expect(resumeRows(panel().rows)[0].checked).toBe(true);
  });

  it("uses a longer pause if available memory cannot be read", async () => {
    api.getAvailableMemoryMiB.mockRejectedValue(new Error("no reading"));
    await openResumeSessions(fragment(["a", "b"]));
    panel().onContinue(["talk-a", "talk-b"]);
    await vi.advanceTimersByTimeAsync(14_999);
    expect(sent()).toEqual(["talk-a"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent()).toEqual(["talk-a", "talk-b"]);
  });

  it("never writes after a failed reservation", async () => {
    api.resumeAction.mockImplementation(async (a: ResumeAction) => {
      if (a.op === "begin") throw new Error("unavailable");
      return {};
    });
    await openResumeSessions(fragment(["a"]));
    panel().onContinue(["talk-a"]);
    await flush();
    expect(sent()).toEqual([]);
    expect(panel().rows[0].result).toBe("uncertain");
  });

  it("does not claim delivery from a successful PTY write without a matching record", async () => {
    api.resumeAction.mockResolvedValue({ sentAt: 17, delivered: false });
    await openResumeSessions(fragment(["a"]));
    panel().onContinue(["talk-a"]);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(panel().rows[0].result).toBe("uncertain");
    expect(resumeRows(panel().rows)[0].selectable).toBe(false);
  });

  it("locks a duplicate receipt immediately without claiming success or retrying", async () => {
    api.resumeAction.mockImplementation(async (action: ResumeAction) => ({
      sentAt: action.op === "begin" ? 17 : null, delivered: false, duplicate: action.op === "verify",
    }));
    await openResumeSessions(fragment(["a"]));
    panel().onContinue(["talk-a"]);
    await flush();
    expect(panel().rows[0].result).toBe("uncertain");
    expect(api.resumeAction).toHaveBeenCalledWith({ op: "finish", id: "talk-a", sentAt: 17, result: "uncertain" });
    panel().onContinue(["talk-a"]);
    await flush();
    expect(sent()).toEqual(["talk-a"]);
  });

  it("keeps dismissed children for the parent check across reloads and never queues them", async () => {
    const main = fragment(["parent", "child"]);
    Object.assign(main.workspaces[0].panes[0].tabs![1], {
      delegated_by_tab_id: "parent", delegated_by_agent_session_id: "talk-parent",
    });
    const parent = { agentSessionId: "talk-parent", state: "background" };
    const child = { agentSessionId: "talk-child", state: "midway" };
    api.resumeSessions.mockResolvedValueOnce({ rows: [parent, child], pending: [] });
    api.dismissSeats.mockResolvedValue(undefined);
    await openResumeSessions(main);
    panel().onDismiss("talk-child");
    await flush();
    expect(resumeRows(panel().rows).map(r => [r.state, r.checked])).toEqual([["waiting", false]]);
    panel().onClose();
    useResumeStore.setState({ panel: null });
    api.resumeSessions.mockResolvedValueOnce({ rows: [parent, { ...child, dismissed: true }], pending: ["talk-child"] });
    await openResumeSessions(main);
    expect(resumeRows(panel().rows).map(r => [r.state, r.checked])).toEqual([["waiting", false]]);
    expect(panel().progress).toBeUndefined();
    panel().onContinue(["talk-child"]);
    await flush();
    expect(sent()).toEqual([]);
  });

  it("keeps safe failures retryable and dismisses only the chosen conversation", async () => {
    api.sendResumeMessage.mockResolvedValue({ result: "notDelivered", reason: "タブを開いてください" });
    await openResumeSessions(fragment(["a", "b"]));
    panel().onContinue(["talk-a"]);
    await flush();
    expect(panel().rows[0]).toMatchObject({ result: "notDelivered", reason: "タブを開いてください" });
    api.dismissSeats.mockResolvedValue(undefined);
    panel().onDismiss("talk-a");
    await flush();
    panel().onClose();
    expect(api.dismissSeats.mock.calls).toEqual([[["talk-a"]]]);
    expect(api.resumeAction).toHaveBeenCalledWith({ op: "close" });
  });
});
