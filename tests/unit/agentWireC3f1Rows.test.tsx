// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TrialItem } from "../../src/lib/agentWireConversation";

// C3f1 step 2 (DESIGN-C3 §8.1): when the text of one message grows, only that message's row is drawn
// again. Markdown is the costly part of a row, so the rows drawn are counted by the text handed to it
// (step 3 moved the rows from the dashboard's MarkdownView to TrialMarkdown).
const drawn = vi.hoisted(() => [] as string[]);
vi.mock(import("../../src/components/dashboard/TrialMarkdown"), async original => ({
  ...await original(),
  TrialMarkdown: ({ text }: { text: string }) => {
    drawn.push(text);
    return <p>{text}</p>;
  },
}));
const { TrialTranscript } = await import("../../src/components/dashboard/TrialTranscript");

const item = (id: string, text: string, role: TrialItem["role"] = "assistant"): TrialItem => ({
  id, position: id, sequence: id, role, title: "", text, details: [], complete: false, truncated: false,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  drawn.length = 0;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function show(items: TrialItem[]) {
  act(() => root.render(<TrialTranscript items={items} omitted={false} history={[]} />));
}

it("C3f1 step 2 draws again only the row whose text grew", () => {
  const first = item("1", "first", "user");
  const second = item("2", "second");
  const third = item("3", "third");
  show([first, second, third]);
  expect(drawn).toEqual(["first", "second", "third"]);
  drawn.length = 0;
  show([first, { ...second, sequence: "4", text: "second, longer" }, third]);
  expect(drawn).toEqual(["second, longer"]);
  expect(Array.from(host.querySelectorAll("article"), row => row.textContent))
    .toEqual(["あなたfirst", "Codexsecond, longer", "Codexthird"]);
});

it("C3f1 step 2 draws only the new row when a message is added", () => {
  const rows = [item("1", "first", "user"), item("2", "second")];
  show(rows);
  drawn.length = 0;
  show([...rows, item("3", "third")]);
  expect(drawn).toEqual(["third"]);
});

it("C3f1 step 2 draws again only the rows whose search hit changed", () => {
  show([item("1", "alpha", "user"), item("2", "beta"), item("3", "gamma")]);
  drawn.length = 0;
  const input = host.querySelector<HTMLInputElement>("input[type=search]")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(input, "gamma");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(drawn).toEqual(["gamma"]);
  expect(host.querySelector("[data-search-hit=true]")?.getAttribute("data-trial-item")).toBe("3");
});
