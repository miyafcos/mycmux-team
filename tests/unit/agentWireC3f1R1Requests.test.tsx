// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialRequestCard } from "../../src/components/terminal/TrialConversation";
import type { WireAnswer, WireRequest } from "../../src/lib/agentWireTypes";
import type { TrialQuestionDraft } from "../../src/stores/trialConversationStore";

// C3f1 stage review, round 1 (C3D/C3f1-stage-r1-fix-plan.md, step 7): the move to the next question is
// tied to the question and the answer that asked for it (F1A-17, F1B-20), keeps the focus in the panel
// (F1A-18), reacts to a digit only when it can choose (F1A-19), keeps a free answer when "その他" is
// pressed again (F1A-20), and an approval whose content is unchecked stays shut (F1B-19).

let host: HTMLDivElement;
let root: Root;
let answers: WireAnswer[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  answers = [];
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const identity = { itemId: "item-1", requestId: "request-1" };
const questions = (count: number, requestId = "request-1"): WireRequest => ({
  ...identity, requestId, type: "question", questions: Array.from({ length: count }, (_, index) => ({
    id: "q" + index, header: "項目 " + (index + 1), question: "どれにしますか " + (index + 1), isSecret: false, isOther: true,
    options: [{ label: "甲 " + index, description: "一つ目" }, { label: "乙 " + index, description: "二つ目" }],
  })),
});

/** Two screens of one conversation: the answers are one shared draft, as the store keeps them. */
function TwoScreens({ request, disabled = false }: { request: WireRequest; disabled?: boolean }) {
  const [draft, setDraft] = useState<TrialQuestionDraft>({});
  const edit = (id: string, answer: TrialQuestionDraft[string]) => setDraft(old => ({ ...old, [id]: answer }));
  return <>
    {["a", "b"].map(name => <div key={name} id={name}>
      <TrialRequestCard request={request} verified disabled={disabled} questionDraft={draft} onEditQuestion={edit}
        onAnswer={answer => answers.push(answer)} />
    </div>)}
  </>;
}

const screen = (name: string) => host.querySelector<HTMLElement>("#" + name)!;
const progress = (name: string) => screen(name).querySelector(".trial-request__progress")?.textContent;
const radios = (name: string) => Array.from(screen(name).querySelectorAll<HTMLInputElement>("input[type=radio]"));
const buttonIn = (name: string, label: string) => Array.from(screen(name).querySelectorAll("button")).find(item => item.textContent === label)!;
const type = (target: HTMLTextAreaElement, value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(target, value);
  target.dispatchEvent(new Event("input", { bubbles: true }));
});
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

it("F1A-17 still moves on when nothing changed the answer in between", () => {
  act(() => root.render(<TwoScreens request={questions(3)} />));
  act(() => radios("a")[0]!.click());
  wait(200);
  expect([progress("a"), progress("b")]).toEqual(["2/3", "1/3"]);
});

it("F1A-17 does not move on when the other screen changed the answer to a free one", () => {
  act(() => root.render(<TwoScreens request={questions(3)} />));
  act(() => radios("a")[0]!.click());
  wait(100);
  act(() => buttonIn("b", "その他").click());
  wait(100);
  expect(progress("a")).toBe("1/3");
  wait(500);
  expect(progress("a")).toBe("1/3");
  expect(screen("a").querySelector("textarea")).not.toBeNull();
});

it("F1A-17 does not move on when the other screen picked another choice", () => {
  act(() => root.render(<TwoScreens request={questions(3)} />));
  act(() => radios("a")[0]!.click());
  wait(100);
  act(() => radios("b")[1]!.click());
  wait(100);
  expect(progress("a")).toBe("1/3");
});

it("F1A-17 does not move on when the reader writes in the free field before the time is up", () => {
  act(() => root.render(<TwoScreens request={questions(3)} />));
  act(() => radios("a")[0]!.click());
  act(() => buttonIn("b", "その他").click());
  type(screen("a").querySelector("textarea")!, "自由な回答");
  wait(300);
  expect([progress("a"), progress("b")]).toEqual(["1/3", "1/3"]);
  expect(screen("a").querySelector("textarea")!.value).toBe("自由な回答");
});

it("F1A-17 does not move on when the card turns off at 199 ms", () => {
  act(() => root.render(<TwoScreens request={questions(3)} />));
  act(() => radios("a")[0]!.click());
  wait(199);
  act(() => root.render(<TwoScreens request={questions(3)} disabled />));
  wait(1);
  expect(progress("a")).toBe("1/3");
});

it("F1B-20 does not take the next question for another request that replaced it at 199 ms", () => {
  act(() => root.render(<TwoScreens request={questions(3)} />));
  act(() => radios("a")[0]!.click());
  wait(199);
  act(() => root.render(<TwoScreens request={questions(3, "request-2")} />));
  wait(1);
  expect([progress("a"), progress("b")]).toEqual(["1/3", "1/3"]);
  wait(500);
  expect(progress("a")).toBe("1/3");
});

it("F1B-20 keeps the page when 前へ is pressed at 199 ms, and leaves no timer behind on removal", () => {
  act(() => root.render(<TwoScreens request={questions(3)} />));
  act(() => radios("a")[0]!.click());
  wait(200);
  expect(progress("a")).toBe("2/3");
  act(() => radios("a")[1]!.click());
  wait(199);
  act(() => buttonIn("a", "前へ").click());
  wait(1);
  expect(progress("a")).toBe("1/3");
  wait(500);
  expect(progress("a")).toBe("1/3");
  act(() => radios("b")[1]!.click());
  wait(199);
  act(() => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
  root = createRoot(host);
});

const press = (target: Element, key: string, init: KeyboardEventInit = {}) => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  act(() => { target.dispatchEvent(event); });
  return event;
};

it("F1A-18 keeps the focus in the panel when the next question replaces the one that was answered", () => {
  act(() => root.render(<TwoScreens request={questions(3)} />));
  const first = radios("a")[0]!;
  act(() => first.focus());
  expect(document.activeElement).toBe(first);
  press(document.activeElement!, "1");
  wait(200);
  expect(progress("a")).toBe("2/3");
  expect(screen("a").contains(document.activeElement)).toBe(true);
  expect(document.activeElement).not.toBe(document.body);
  // The digit keys still reach the panel: the second question is answered from the keyboard too.
  press(document.activeElement!, "2");
  expect(radios("a").map(item => item.checked)).toEqual([false, true]);
  wait(200);
  expect(progress("a")).toBe("3/3");
  expect(screen("a").contains(document.activeElement)).toBe(true);
});

it("F1A-18 does not take the focus from outside the panel", () => {
  const outside = document.createElement("input");
  document.body.append(outside);
  try {
    act(() => root.render(<TwoScreens request={questions(3)} />));
    act(() => outside.focus());
    act(() => radios("a")[0]!.click());
    wait(200);
    expect(progress("a")).toBe("2/3");
    expect(document.activeElement).toBe(outside);
  } finally {
    outside.remove();
  }
});

it("F1A-19 chooses with a digit only without any modifier, on a card that can choose, within the choices", () => {
  act(() => root.render(<TwoScreens request={questions(2)} />));
  const panel = screen("a").querySelector(".trial-conversation__request")!;
  for (const init of [{ shiftKey: true }, { metaKey: true }, { ctrlKey: true }, { altKey: true }]) {
    const event = press(panel, "1", init);
    expect([event.defaultPrevented, radios("a").map(item => item.checked)]).toEqual([false, [false, false]]);
  }
  expect(press(panel, "3").defaultPrevented).toBe(false);
  expect(press(panel, "0").defaultPrevented).toBe(false);
  const chosen = press(panel, "2");
  expect([chosen.defaultPrevented, radios("a").map(item => item.checked)]).toEqual([true, [false, true]]);
});

it("F1A-19 leaves the digit alone on a card that cannot choose", () => {
  act(() => root.render(<TwoScreens request={questions(2)} disabled />));
  const panel = screen("a").querySelector(".trial-conversation__request")!;
  const event = press(panel, "1");
  expect([event.defaultPrevented, radios("a").map(item => item.checked)]).toEqual([false, [false, false]]);
  const secret = { ...(questions(1) as Extract<WireRequest, { type: "question" }>) };
  secret.questions = secret.questions.map(item => ({ ...item, isSecret: true }));
  act(() => root.render(<TwoScreens request={secret} />));
  expect(press(screen("a").querySelector(".trial-conversation__request")!, "1").defaultPrevented).toBe(false);
});

it("F1A-20 keeps what was written when 「その他」 is pressed again", () => {
  act(() => root.render(<TwoScreens request={questions(2)} />));
  act(() => buttonIn("a", "その他").click());
  type(screen("a").querySelector("textarea")!, "自由な回答");
  expect([screen("a").querySelector("textarea")!.value, screen("b").querySelector("textarea")!.value]).toEqual(["自由な回答", "自由な回答"]);
  act(() => buttonIn("a", "その他").click());
  expect([screen("a").querySelector("textarea")!.value, screen("b").querySelector("textarea")!.value]).toEqual(["自由な回答", "自由な回答"]);
  act(() => buttonIn("b", "その他").click());
  expect(screen("a").querySelector("textarea")!.value).toBe("自由な回答");
  // A choice, then 「その他」: the free field starts empty, as before.
  act(() => radios("a")[0]!.click());
  act(() => buttonIn("a", "その他").click());
  expect(screen("a").querySelector("textarea")!.value).toBe("");
});

const approval = (fields: Partial<Extract<WireRequest, { type: "commandApproval" }>> = {}): WireRequest => ({
  ...identity, type: "commandApproval", command: "npm test", cwd: "/fixture", reason: "試験を流します",
  networkContext: null, additionalPermissions: null, canAccept: true, ...fields,
});

const unchecked: [string, WireRequest, boolean][] = [
  ["the request is unreadable on an unverified version", approval({ canAccept: false }), false],
  ["the request cannot be accepted", approval({ canAccept: false }), true],
  ["the content is missing", approval({ command: null, cwd: null, reason: null }), true],
];

for (const [name, request, verified] of unchecked) {
  it(`F1B-19 keeps 今回だけ許可 shut after the whole content is opened when ${name}`, () => {
    act(() => root.render(<TrialRequestCard request={request} verified={verified} disabled={false} onAnswer={answer => answers.push(answer)} />));
    const details = host.querySelector("details")!;
    act(() => { details.open = true; details.dispatchEvent(new Event("toggle")); });
    const accept = Array.from(host.querySelectorAll("button")).find(item => item.textContent === "今回だけ許可")!;
    expect(accept.disabled).toBe(true);
    expect(host.textContent).toContain("許可できません");
    act(() => accept.click());
    expect(answers).toEqual([]);
  });
}
