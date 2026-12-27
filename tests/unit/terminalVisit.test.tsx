// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}), emit: vi.fn() }));
const connect = vi.hoisted(() => vi.fn(() => () => {}));
vi.mock("../../src/stores/liveBriefStore", async original => ({
  ...await original<typeof import("../../src/stores/liveBriefStore")>(), connectLiveBriefStore: connect,
}));
import { liveTerms } from "../../src/components/terminal/terminalCache";
import { beginTerminalVisit, useTerminalVisit, VISIT_ANSWERED_MS, writes } from "../../src/components/terminal/useTerminalVisit";
import { clearSessionFrontendActivity, getSessionFrontendActivity, markSessionFrontendActivity } from "../../src/lib/agentDormancy";
import { writeToSession } from "../../src/lib/ipc";
import { forgetSessionDraft, observeSessionInput } from "../../src/lib/inputLineDraft";
import { AGENT_TAB_VIEW_KEY, useAgentTabViewStore } from "../../src/stores/agentTabViewStore";
import { useComposerStore } from "../../src/stores/composerStore";
import { useLiveBriefStore } from "../../src/stores/liveBriefStore";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import type { Seat, SeatKind } from "../../src/lib/seat";
import { sampleSeat } from "../helpers/sampleSeat";

const TAB = "tab", PTY = "pty", BEGAN = 1_000;
let root: Root, host: HTMLDivElement, visiting: boolean, returned: { current: boolean };
function Probe() { ({ visiting, returned } = useTerminalVisit(TAB, PTY)); return null; }
const mount = () => act(async () => root.render(<Probe />));
const seat = (kind: SeatKind, over: Partial<Seat> = {}) => act(async () =>
  useSessionAttentionStore.setState({ seatBySession: { [PTY]: sampleSeat(kind, { turn_active: kind === "working", turn_started_at: BEGAN, ...over }) } }));
const begin = () => act(async () => beginTerminalVisit(TAB, PTY));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
// Keys pressed in the terminal.
const keys = (data: string) => { markSessionFrontendActivity(PTY); observeSessionInput(PTY, data); };

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  useAgentTabViewStore.setState({ views: {}, visits: {} });
  useSessionAttentionStore.setState({ attentionBySession: {}, seatBySession: {} });
  useLiveBriefStore.getState().reset();
  clearSessionFrontendActivity(PTY);
  forgetSessionDraft(PTY);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await mount();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("a visit to the terminal of a tab on its conversation", () => {
  it("ends once the permission it was for is answered, and is never saved as a choice", async () => {
    await seat("needs_answer"); await begin();
    expect(visiting).toBe(true);
    expect(useAgentTabViewStore.getState().views).toEqual({});
    expect(localStorage.getItem(AGENT_TAB_VIEW_KEY)).toBeNull();
    await pass(60_000);
    expect(visiting).toBe(true);
    await seat("working");
    await pass(VISIT_ANSWERED_MS - 1);
    expect(visiting).toBe(true);
    await pass(1);
    expect(visiting).toBe(false);
    expect(returned.current).toBe(true);
  });

  it("keeps the record coming while the conversation that read it is away", async () => {
    const stop = vi.fn();
    connect.mockClear().mockReturnValue(stop);
    await seat("needs_answer");
    expect(connect).not.toHaveBeenCalled();
    await begin();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    await seat("working"); await pass(VISIT_ANSWERED_MS);
    expect(visiting).toBe(false);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("stays through a second permission that follows the first", async () => {
    await seat("needs_answer"); await begin();
    await seat("working"); await pass(VISIT_ANSWERED_MS - 100);
    await seat("needs_answer"); await pass(5_000);
    expect(visiting).toBe(true);
    await seat("idle"); await pass(VISIT_ANSWERED_MS);
    expect(visiting).toBe(false);
  });

  it.each(["input", "approval"])("counts an %s the seat does not show yet", async kind => {
    await act(async () => useSessionAttentionStore.setState({ attentionBySession: { [PTY]: { kind } as never } }));
    await begin(); await pass(5_000);
    expect(visiting).toBe(true);
    await act(async () => useSessionAttentionStore.setState({ attentionBySession: { [PTY]: { kind: "none" } as never } }));
    await pass(VISIT_ANSWERED_MS);
    expect(visiting).toBe(false);
  });

  it("keeps a command's screen until the next reply starts", async () => {
    await seat("working"); await begin();
    await seat("ended"); await pass(60_000);
    expect(visiting).toBe(true);
    await seat("working"); await pass(5_000);
    expect(visiting).toBe(true);
    await seat("working", { turn_started_at: BEGAN + 90_000 });
    expect(visiting).toBe(false);
  });

  it("ends when the menu a command opened has been answered", async () => {
    await seat("idle"); await begin();
    await seat("needs_answer"); await pass(3_000);
    await seat("idle"); await pass(VISIT_ANSWERED_MS);
    expect(visiting).toBe(false);
  });

  it("leaves the terminal to someone who types on after the answer, until that starts a reply", async () => {
    await seat("needs_answer"); await begin();
    markSessionFrontendActivity(PTY);
    await pass(1);
    await seat("idle"); await pass(300);
    markSessionFrontendActivity(PTY);
    await pass(60_000);
    expect(visiting).toBe(true);
    await seat("working", { turn_started_at: BEGAN + 90_000 });
    expect(visiting).toBe(false);
  });

  it.each([["the report that the focus left", "\x1b[O", false], ["both focus reports", "\x1b[O\x1b[I", false],
    ["a reply to the program in it", "\x1b[?62;c", true]] as const)("goes back although the terminal itself writes %s", async (_, data, reply) => {
    await seat("needs_answer"); await begin();
    keys("1"); await pass(1);
    await seat("idle"); await pass(300);
    await act(async () => writeToSession(PTY, data, reply));
    expect(getSessionFrontendActivity(PTY)).toBe(Date.now());
    await pass(2_000);
    expect(visiting).toBe(false);
    expect(returned.current).toBe(true);
  });

  it.each(["次も", "\x1b[A", "\x1b[O次"])("stays when %j is typed there instead", async data => {
    await seat("needs_answer"); await begin();
    keys("1"); await pass(1);
    await seat("idle"); await pass(300);
    await act(async () => writeToSession(PTY, data));
    await pass(60_000);
    expect(visiting).toBe(true);
  });

  it("does not cover a line begun in the terminal before the next reply is seen", async () => {
    await seat("needs_answer"); await begin();
    keys("続きは"); await pass(1);
    await seat("working", { turn_started_at: BEGAN + 90_000 });
    await pass(9_000);
    expect(visiting).toBe(true);
    await pass(1_500);
    expect(visiting).toBe(false);
  });

  it("does not cover a line begun before the answer is seen to be taken", async () => {
    await seat("needs_answer"); await begin();
    keys("続きは"); await pass(1);
    await seat("idle");
    await pass(5_000);
    expect(visiting).toBe(true);
    await pass(5_500);
    expect(visiting).toBe(false);
  });

  it("leaves the terminal to someone who types on while such a line is waited for", async () => {
    await seat("working"); await begin();
    keys("n");
    await seat("working", { turn_started_at: BEGAN + 90_000 });
    await pass(200);
    keys("o");
    await pass(60_000);
    expect(visiting).toBe(true);
  });

  it("comes back at once when the reply follows an Enter", async () => {
    await seat("idle"); await begin();
    keys("なおして\r");
    await seat("working", { turn_started_at: BEGAN + 90_000 });
    expect(visiting).toBe(false);
  });

  it("comes back as soon after a menu answered with a key, the second time as the first", async () => {
    await seat("needs_answer"); await begin();
    keys("1");
    await seat("working");
    await pass(300);
    await seat("needs_answer");
    keys("1");
    await seat("working");
    await pass(VISIT_ANSWERED_MS - 1);
    expect(visiting).toBe(true);
    await pass(801);
    expect(visiting).toBe(false);
  });

  it("stops waiting for a line when a question comes, and waits again for its answer", async () => {
    await seat("working"); await begin();
    keys("a");
    await seat("working", { turn_started_at: BEGAN + 90_000 });
    await seat("needs_answer", { turn_started_at: BEGAN + 90_000 });
    await pass(60_000);
    expect(visiting).toBe(true);
    await seat("working", { turn_started_at: BEGAN + 90_000 });
    await pass(VISIT_ANSWERED_MS - 1);
    expect(visiting).toBe(true);
    await pass(1);
    expect(visiting).toBe(false);
  });

  it("leaves no timer behind when it is taken away while waiting", async () => {
    await seat("working"); await begin();
    keys("a");
    await seat("working", { turn_started_at: BEGAN + 90_000 });
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => root.render(null));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not cover words that are being converted, whether after the answer or as a reply starts", async () => {
    const element = document.createElement("div");
    element.innerHTML = '<div class="composition-view active">なおして</div>';
    liveTerms.set(PTY, { element } as never);
    try {
      await seat("needs_answer"); await begin();
      await seat("idle"); await pass(60_000);
      expect(visiting).toBe(true);
      await seat("working", { turn_started_at: BEGAN + 90_000 }); await pass(5_000);
      expect(visiting).toBe(true);
      element.firstElementChild!.classList.remove("active");
      await seat("ended"); await pass(5_000);
      expect(visiting).toBe(true);
      await seat("working", { turn_started_at: BEGAN + 180_000 });
      expect(visiting).toBe(false);
    } finally {
      liveTerms.delete(PTY);
    }
  });

  it("does not cover a message being written in the input below it, whether after the answer or as a reply starts", async () => {
    const below = document.body.appendChild(document.createElement("div"));
    below.dataset.composerSession = PTY;
    const field = below.appendChild(document.createElement("textarea"));
    const draft = (text: string) => act(async () => useComposerStore.getState().setDraft(PTY, text));
    try {
      field.focus(); await draft("なおして");
      await seat("needs_answer"); await begin();
      await seat("idle"); await pass(60_000);
      expect(visiting).toBe(true);
      await seat("working", { turn_started_at: BEGAN + 90_000 }); await pass(5_000);
      expect(visiting).toBe(true);
      // Sent: the field is empty, and the reply to it is the next one.
      await draft("");
      await seat("working", { turn_started_at: BEGAN + 180_000 });
      expect(visiting).toBe(false);
    } finally {
      useComposerStore.getState().clearDraft(PTY);
      below.remove();
    }
  });

  it.each(["after the answer", "as a reply starts"])("comes back once the draft below is all deleted %s", async when => {
    const below = document.body.appendChild(document.createElement("div"));
    below.dataset.composerSession = PTY;
    const field = below.appendChild(document.createElement("textarea"));
    const draft = (text: string) => act(async () => useComposerStore.getState().setDraft(PTY, text));
    try {
      field.focus(); await draft("なおして");
      if (when === "after the answer") {
        await seat("needs_answer"); await begin();
        await seat("idle");
      } else {
        await seat("idle"); await begin();
        await seat("working", { turn_started_at: BEGAN + 90_000 });
      }
      await pass(60_000);
      expect(visiting).toBe(true);
      await draft("");
      await pass(500);
      expect(visiting).toBe(false);
      expect(returned.current).toBe(true);
    } finally {
      useComposerStore.getState().clearDraft(PTY);
      below.remove();
    }
  });

  it("covers a draft nobody is writing", async () => {
    await act(async () => useComposerStore.getState().setDraft(PTY, "なおして"));
    try {
      await seat("needs_answer"); await begin();
      await seat("idle"); await pass(VISIT_ANSWERED_MS);
      expect(visiting).toBe(false);
    } finally {
      useComposerStore.getState().clearDraft(PTY);
    }
  });

  it.each(["terminal", "conversation"] as const)("gives way to a choice of the %s", async view => {
    await seat("needs_answer"); await begin();
    await act(async () => useAgentTabViewStore.getState().setView(TAB, view));
    expect(visiting).toBe(false);
    expect(returned.current).toBe(false);
    expect(useAgentTabViewStore.getState().views).toEqual({ [TAB]: view });
    await seat("working"); await pass(5_000);
    expect(useAgentTabViewStore.getState().views).toEqual({ [TAB]: view });
  });

  it("takes a key for writing, and not what the terminal writes by itself", async () => {
    await writeToSession(PTY, "\x1b[O"); await writeToSession(PTY, "\x1b]11;rgb:0000/0000/0000\x1b\\", true);
    expect(getSessionFrontendActivity(PTY)).toBe(Date.now());
    expect(writes(PTY)).toBe(false);
    await writeToSession(PTY, "a");
    expect(writes(PTY)).toBe(true);
    await pass(1_000);
    expect(writes(PTY)).toBe(false);
  });

  it("ends after a remount when the answer was taken in between", async () => {
    await seat("needs_answer"); await begin();
    await act(async () => root.render(null));
    await seat("working"); await pass(5_000);
    await mount();
    expect(visiting).toBe(true);
    await pass(VISIT_ANSWERED_MS);
    expect(visiting).toBe(false);
  });
});
