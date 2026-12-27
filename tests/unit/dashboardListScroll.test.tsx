// @vitest-environment jsdom
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../src/components/dashboard/DashboardCardRow", () => ({
  DashboardCardRow: ({ card }: { card: { tab: { id: string } } }) => <div data-dashboard-row={card.tab.id} />,
  displayStateColor: () => "", displayStateLabel: () => "", stallLabel: () => "", statePillStyle: () => ({}),
}));

import { DashboardSessionList } from "../../src/components/dashboard/DashboardSessionList";

let host: HTMLDivElement, root: Root;
let height: number;
let resized: () => void;
const reveal = vi.fn();
const hover = vi.fn();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resized = callback; }
    observe() {}
    disconnect() {}
  });
  height = 400;
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
  HTMLElement.prototype.scrollIntoView = reveal;
  reveal.mockReset();
  hover.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(selected: string, mode: "project" | "activity" = "project") {
  const sections = [{ key: "a", title: "作業中", rows: ["one", "two"].map(id => ({ card: { tab: { id } }, depth: 0 })) }];
  await act(async () => root.render(<DashboardSessionList
    attentionCount={0} sections={sections as never} mode={mode} onModeChange={() => {}} hideWorkspaceBadge={false}
    selectedTabId={selected} now={0} onSelect={() => {}} onJump={() => {}} onHoverChange={hover}
    query="" searchInputRef={createRef<HTMLInputElement>()} onQueryChange={() => {}} onListFocusChange={() => {}}
    onClose={() => {}} clearDoneCount={0} onClearDone={() => {}} filteredSummary={null} attentionOpen={false}
    onOpenAttention={() => {}} collapsed={false} onToggleCollapsed={() => {}}
  />));
}

const revealed = () => reveal.mock.instances.map(row => (row as HTMLElement).dataset.dashboardRow);

/** The rows grow, as when a heading wraps onto a second line. */
function grow() {
  height += 20;
  act(() => resized());
}

it("brings the selected card back into view when the rows grow after it was opened", async () => {
  await render("two");
  act(() => resized());
  reveal.mockClear();
  grow();
  expect(revealed()).toEqual(["two"]);
  // Nothing changed size, so nothing moves.
  act(() => resized());
  expect(revealed()).toEqual(["two"]);
});

it("leaves the list where the reader scrolled it, until another card is chosen", async () => {
  await render("two");
  host.querySelector(".cmux-dash-list-scroll")!.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
  reveal.mockClear();
  grow();
  expect(revealed()).toEqual([]);
  await render("one");
  reveal.mockClear();
  grow();
  expect(revealed()).toEqual(["one"]);
});

it("follows the selected card while the pointer only rests on the list", async () => {
  await render("two");
  act(() => resized());
  act(() => { host.querySelector(".cmux-dash-list")!.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
  expect(hover).toHaveBeenCalledWith(true);
  reveal.mockClear();
  grow();
  expect(revealed()).toEqual(["two"]);
});

it.each(["activity", "project"] as const)("stays where a switch to the %s view put the list", async view => {
  const other = view === "activity" ? "project" : "activity";
  await render("two", view);
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-list-mode="${other}"]`)!.click());
  await render("two", other);
  await act(async () => host.querySelector<HTMLButtonElement>(`[data-list-mode="${view}"]`)!.click());
  await render("two", view);
  reveal.mockClear();
  grow();
  expect(revealed()).toEqual([]);
  // Choosing another card follows again.
  await render("one", view);
  reveal.mockClear();
  grow();
  expect(revealed()).toEqual(["one"]);
});
