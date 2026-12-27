// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const pane = vi.hoisted(() => ({ parsing: false, counter: 7, buffered: false, lines: ["one"], read: 0 }));
vi.mock("../../src/components/layout/socketCommands", () => ({
  readPaneTail: async () => { pane.read += 1; return [...pane.lines]; },
}));
vi.mock("../../src/components/terminal/XTermWrapper", () => ({
  getTerminalWriteCounter: () => pane.counter,
  hasTerminalBuffer: () => pane.buffered,
}));
vi.mock("../../src/components/terminal/terminalCache", () => ({ isTerminalParsingCurrentOutput: () => pane.parsing }));
import { DashboardTerminalTab } from "../../src/components/dashboard/DashboardTerminalTab";

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(pane, { parsing: false, counter: 7, buffered: false, lines: ["one"], read: 0 });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = async () => {
  await act(async () => root.render(<DashboardTerminalTab sessionId="shell" />));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
};
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it.each([["hidden behind the dashboard", true], ["in another window", false]])("keeps showing new output of a terminal %s", async (_where, buffered) => {
  pane.buffered = buffered;
  await show();
  expect(host.textContent).toBe("one");
  pane.lines = ["one", "two"];
  await wait(2_100);
  expect(host.textContent).toBe("one\ntwo");
});

it("reads a terminal that is parsing only when it wrote something", async () => {
  pane.parsing = pane.buffered = true;
  await show();
  const before = pane.read;
  await wait(4_200);
  expect(pane.read).toBe(before);
  pane.counter += 1;
  await wait(2_100);
  expect(pane.read).toBe(before + 1);
});

it("shows the newest line until the reader scrolls up", async () => {
  let height = 900;
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  await show();
  const view = host.querySelector<HTMLElement>(".cmux-dashboard-chat")!;
  expect(view.scrollTop).toBe(900);
  height = 1_200;
  pane.lines = ["one", "two"];
  await wait(2_100);
  expect(view.scrollTop).toBe(1_200);
  view.scrollTop = 100;
  await act(async () => view.dispatchEvent(new Event("scroll")));
  height = 1_500;
  pane.lines = ["one", "two", "three"];
  await wait(2_100);
  expect(view.scrollTop).toBe(100);
});
