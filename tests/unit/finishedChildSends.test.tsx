// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ handleSocketCommand: vi.fn(async () => ({ ok: true, confirmed: true })) }));

vi.mock("@tauri-apps/api/core", async original => ({
  ...await original<typeof import("@tauri-apps/api/core")>(),
  invoke: vi.fn(async (command: string) => command === "human_sent_snapshot" ? { since: 1_000, sent: {} } : undefined),
}));
vi.mock("@tauri-apps/api/event", async original => ({
  ...await original<typeof import("@tauri-apps/api/event")>(), listen: vi.fn(async () => () => {}),
}));
vi.mock("../../src/components/layout/socketCommands", () => ({ handleSocketCommand: mocks.handleSocketCommand }));
vi.mock("../../src/components/terminal/terminalCache", () => ({
  enqueueSessionWrite: vi.fn(), chunkedWrite: vi.fn(), registerTerminalCacheEvictionCleanup: () => () => {},
}));
vi.mock("../../src/lib/focusController", () => ({ focusController: { focusSessionSoon: vi.fn(), request: vi.fn() } }));

import { PaneComposer } from "../../src/components/composer/PaneComposer";
import { foldedChildren, type FoldSource } from "../../src/lib/finishedChildWatch";
import { loadHumanSent } from "../../src/lib/humanSent";
import { sampleSeat } from "../helpers/sampleSeat";

const ENDED = 1_000_000;
const card = (id: string): FoldSource => ({
  tab: {
    id, sessionId: `${id}-pty`, agentId: "claude", agentKind: "claude", agentSessionId: `${id}-talk`, type: "terminal",
    delegatedByTabId: "parent", delegatedByAgentSessionId: "parent-talk", delegatedAt: 5_000,
  },
  seat: sampleSeat("ended", { turn_ended_at: ENDED }),
  agentKind: "claude",
});
const folded = () => [...foldedChildren([card("typed"), card("left-alone")],
  { on: new Set(), left: new Map(), drafts: new Set() }, ENDED + 60 * 60_000)].sort();

let container: HTMLDivElement, root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  for (const id of ["typed", "left-alone"]) {
    localStorage.setItem(`mycmux.dormantFinished.v1:${id}-talk`, JSON.stringify({ endedAt: ENDED, startedAt: null }));
  }
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("a child the user wrote to", () => {
  it("leaves the finished children once text is typed and sent under its terminal", async () => {
    // The replies are old enough to fold, but the input record has not arrived yet.
    expect(folded()).toEqual([]);
    await loadHumanSent();
    expect(folded()).toEqual(["left-alone", "typed"]);
    await act(async () => root.render(<PaneComposer sessionId="typed-pty" target={{ command: "claude", agentKind: "claude" }} />));
    const input = container.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "one more thing");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(mocks.handleSocketCommand).toHaveBeenCalledWith("pane.send_text", expect.objectContaining({ enter: true }));
    expect(folded()).toEqual(["left-alone"]);
  });
});
