// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const markSeatsOpened = vi.hoisted(() => vi.fn());
vi.mock("../../src/lib/ipc", () => ({ markSeatsOpened }));

import { useSeatOpened } from "../../src/hooks/useSeatOpened";
import { isUserPresent, watchUserPresence } from "../../src/lib/userPresence";
import { useSessionAttentionStore } from "../../src/stores/sessionAttentionStore";
import { sampleSeat } from "../helpers/sampleSeat";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let readable: boolean;
const isReadable = () => readable;

function Conversation({ shown, conversation }: { shown: boolean; conversation?: string }) {
  useSeatOpened("pty", shown, isReadable, conversation);
  return null;
}

const publish = (unread: boolean, endedAt = 1_000) => useSessionAttentionStore.setState({
  seatBySession: { pty: sampleSeat("ended", { unread, review: unread, turn_ended_at: endedAt }) },
});
const move = () => window.dispatchEvent(new Event("pointermove"));
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let root: Root;
let stop: () => void;
let front: boolean;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000_000);
  markSeatsOpened.mockReset().mockResolvedValue(undefined);
  localStorage.clear();
  useSessionAttentionStore.getState().resetForTests();
  front = true;
  vi.spyOn(document, "hasFocus").mockImplementation(() => front);
  readable = true;
  stop = watchUserPresence();
  move();
  root = createRoot(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  stop();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const show = (shown: boolean) => act(async () => root.render(<Conversation shown={shown} />));

describe("a reply counts as read", () => {
  it("after a second on the screen, within two seconds", async () => {
    publish(true);
    await show(true);
    await pass(750);
    expect(markSeatsOpened).not.toHaveBeenCalled();
    await pass(1_000);
    expect(markSeatsOpened).toHaveBeenCalledExactlyOnceWith(["pty"], [{ turn_ended_at: 1_000, attention_id: null }]);
    await act(async () => publish(false));
    await pass(10_000);
    expect(markSeatsOpened).toHaveBeenCalledTimes(1);
  });

  it("not while it is hidden, passed by, or read before", async () => {
    publish(true);
    await show(false);
    await pass(5_000);
    await show(true);
    await pass(500);
    await show(false);
    await pass(5_000);
    await act(async () => publish(false));
    await show(true);
    await pass(5_000);
    expect(markSeatsOpened).not.toHaveBeenCalled();
  });

  it("not while nobody is there, and as soon as somebody comes back", async () => {
    await show(true);
    await pass(61_000);
    await act(async () => publish(true));
    await pass(600_000);
    expect(markSeatsOpened).not.toHaveBeenCalled();
    move();
    await pass(1_250);
    expect(markSeatsOpened).toHaveBeenCalledTimes(1);
  });

  it("not because the app came to the front by itself", async () => {
    await show(true);
    await pass(61_000);
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    await act(async () => publish(true));
    await pass(5_000);
    expect(markSeatsOpened).not.toHaveBeenCalled();
  });

  it("not while its text is still being read", async () => {
    readable = false;
    publish(true);
    await show(true);
    await pass(5_000);
    expect(markSeatsOpened).not.toHaveBeenCalled();
    readable = true;
    await pass(1_250);
    expect(markSeatsOpened).toHaveBeenCalledTimes(1);
  });

  it("waits a full second if the text arrives just before the first check", async () => {
    readable = false;
    publish(true);
    await show(true);
    await pass(249);
    readable = true;
    await pass(999);
    expect(markSeatsOpened).not.toHaveBeenCalled();
    await pass(2);
    expect(markSeatsOpened).toHaveBeenCalledTimes(1);
  });

  it("starts over when the document is hidden between two checks", async () => {
    publish(true);
    await show(true);
    await pass(800);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(100);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await pass(999);
    expect(markSeatsOpened).not.toHaveBeenCalled();
    await pass(101);
    expect(markSeatsOpened).toHaveBeenCalledTimes(1);
  });

  it("keeps the conversation when a reply with background work has no notification", async () => {
    useSessionAttentionStore.setState({ seatBySession: {
      pty: sampleSeat("background", { unread: true, turn_ended_at: 1_000 }),
    } });
    await act(async () => root.render(<Conversation shown conversation="first" />));
    await pass(750);
    await act(async () => root.render(<Conversation shown conversation="next" />));
    await pass(750);
    expect(markSeatsOpened).not.toHaveBeenCalled();
    await pass(500);
    expect(markSeatsOpened).toHaveBeenCalledExactlyOnceWith(["pty"], [
      { turn_ended_at: 1_000, attention_id: null, agent_session_id: "next" },
    ]);
  });

  it("reports only the conversation and reply that stayed in view", async () => {
    const conversation = (id: string) => useSessionAttentionStore.setState({
      attentionBySession: { pty: {
        sessionId: "pty", sessionEpoch: 1, attentionId: id, kind: "done", detail: null,
        sessionRevision: 1, uiState: "done", stateSince: 1_000, occurrenceOrder: 1,
      } },
    });
    publish(true);
    conversation("first:row");
    await show(true);
    await pass(750);
    await act(async () => conversation("other:row"));
    await pass(750);
    expect(markSeatsOpened).not.toHaveBeenCalled();
    await pass(500);
    expect(markSeatsOpened).toHaveBeenCalledExactlyOnceWith(["pty"], [
      { turn_ended_at: 1_000, attention_id: "other:row" },
    ]);
  });

  it("by itself: the time of the one before does not count for a new one", async () => {
    publish(true);
    await show(true);
    await pass(750);
    await act(async () => publish(true, 2_000));
    await pass(750);
    expect(markSeatsOpened).not.toHaveBeenCalled();
    await pass(500);
    expect(markSeatsOpened).toHaveBeenCalledTimes(1);
  });

  it("not while another program is in front", async () => {
    front = false;
    window.dispatchEvent(new Event("blur"));
    publish(true);
    await show(true);
    move();
    await pass(5_000);
    expect(markSeatsOpened).not.toHaveBeenCalled();
  });

  it("again after another second when the first report was lost", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    markSeatsOpened.mockRejectedValueOnce(new Error("gone"));
    publish(true);
    await show(true);
    await pass(2_250);
    expect(markSeatsOpened).toHaveBeenCalledTimes(2);
  });
});

it("a second window is told that the user is in the first one", () => {
  front = false;
  window.dispatchEvent(new Event("blur"));
  expect(isUserPresent()).toBe(false);
  // What the other window writes when it comes to the front.
  localStorage.setItem("mycmux:front-window", "window-2");
  expect(isUserPresent()).toBe(true);
  expect(isUserPresent(Date.now() + 61_000)).toBe(false);
  // This window is told only now that it is not in front any more.
  window.dispatchEvent(new Event("blur"));
  expect(isUserPresent()).toBe(true);
});
