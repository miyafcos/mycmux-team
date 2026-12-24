// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialRequestCard } from "../../src/components/terminal/TrialConversation";
import type { WireAnswer, WireRequest } from "../../src/lib/agentWireTypes";

// C3f1 step 7 (DESIGN-C3 §8.1, rebuilt from T3's TimelinePendingApprovalRow.tsx and
// ComposerPendingUserInputPanel.tsx): an approval names its kind, what it acts on, the reason and that
// it waits; a question is asked one at a time with its place ("1/3"), numbered choices, digit keys and a
// move to the next question 200ms after a choice. mycmux's rules stay: the content must be opened before
// a one-time approval, and nothing is allowed when the content cannot be checked.

let host: HTMLDivElement;
let root: Root;
let answers: WireAnswer[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  answers = [];
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

function show(request: WireRequest, verified = true) {
  act(() => root.render(<TrialRequestCard request={request} verified={verified} disabled={false}
    onAnswer={answer => answers.push(answer)} />));
}

const text = (selector: string) => host.querySelector(selector)?.textContent ?? null;
const button = (label: string) => Array.from(host.querySelectorAll("button")).find(item => item.textContent === label);

const identity = { itemId: "item-1", requestId: "request-1" };
const command = (fields: Partial<Extract<WireRequest, { type: "commandApproval" }>> = {}): WireRequest => ({
  ...identity, type: "commandApproval", command: "npm test\n  --watch", cwd: "/fixture", reason: "試験を流します",
  networkContext: null, additionalPermissions: null, canAccept: true, ...fields,
});

it("C3f1 step 7 names an approval's kind, what it runs, why, and that it waits", () => {
  show(command());
  expect(text(".trial-request__kind")).toBe("コマンドの実行の承認");
  expect(text(".trial-request__waiting")).toBe("承認を待っています");
  expect(text(".trial-request__target")).toBe("npm test");
  expect(text(".trial-request__reason")).toBe("試験を流します");
  const detail = host.querySelector<HTMLElement>("pre.trial-request__detail")!;
  expect(detail.tabIndex).toBe(0);
  expect(detail.textContent).toContain("作業フォルダ /fixture");
  expect(button("今回だけ許可")?.disabled).toBe(true);
  const details = host.querySelector("details")!;
  act(() => { details.open = true; details.dispatchEvent(new Event("toggle")); });
  expect(button("今回だけ許可")?.disabled).toBe(false);
  act(() => button("今回だけ許可")!.click());
  expect(answers).toEqual([{ decision: "accept" }]);
});

it("C3f1 step 7 names a file change and a network approval, and still refuses what it cannot check", () => {
  show({ ...identity, type: "fileApproval", reason: null, grantRoot: null, canAccept: true,
    changes: [{ path: "src/a.ts", kind: { type: "update" }, diff: "d" }, { path: "src/b.ts", kind: { type: "add" }, diff: "d" }] });
  expect(text(".trial-request__kind")).toBe("ファイルの変更の承認");
  expect(text(".trial-request__target")).toBe("src/a.ts ほか 1 件");
  expect(host.querySelector(".trial-request__reason")).toBeNull();
  show(command({ command: null, networkContext: { protocol: "https", host: "example.test" } }));
  expect(text(".trial-request__kind")).toBe("ネットワークへの接続の承認");
  expect(text(".trial-request__target")).toBe("https example.test");
  show(command({ canAccept: false }), false);
  expect(text(".trial-request__waiting")).toBe("承認を待っています");
  expect(host.textContent).toContain("許可できません");
});

const questions = (count: number): WireRequest => ({
  ...identity, type: "question", questions: Array.from({ length: count }, (_, index) => ({
    id: "q" + index, header: "項目 " + (index + 1), question: "どれにしますか " + (index + 1), isSecret: false, isOther: index === 1,
    options: [{ label: "甲 " + index, description: "一つ目" }, { label: "乙 " + index, description: "二つ目" }],
  })),
});

const radios = () => Array.from(host.querySelectorAll<HTMLInputElement>("input[type=radio]"));

it("C3f1 step 7 asks one question at a time, numbers the choices and moves on after a choice", () => {
  vi.useFakeTimers();
  show(questions(3));
  expect(text(".trial-request__progress")).toBe("1/3");
  expect(host.querySelectorAll("fieldset")).toHaveLength(1);
  expect(text("legend")).toBe("項目 1");
  expect(Array.from(host.querySelectorAll(".trial-request__number"), item => item.textContent)).toEqual(["1", "2"]);
  expect(button("次へ")?.disabled).toBe(true);
  expect(button("前へ")).toBeUndefined();
  expect(button("回答を送る")).toBeUndefined();
  act(() => radios()[1]!.click());
  act(() => { vi.advanceTimersByTime(199); });
  expect(text(".trial-request__progress")).toBe("1/3");
  act(() => { vi.advanceTimersByTime(1); });
  expect(text(".trial-request__progress")).toBe("2/3");
  act(() => button("前へ")!.click());
  expect([text(".trial-request__progress"), radios()[1]!.checked]).toEqual(["1/3", true]);
  act(() => button("次へ")!.click());
  act(() => button("その他")!.click());
  const typed = host.querySelector("textarea")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setValue.call(typed, "自由な回答");
    typed.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => button("次へ")!.click());
  expect(text(".trial-request__progress")).toBe("3/3");
  act(() => button("前へ")!.click());
  expect([text(".trial-request__progress"), host.querySelector("textarea")?.value]).toEqual(["2/3", "自由な回答"]);
  act(() => button("次へ")!.click());
  expect(text(".trial-request__progress")).toBe("3/3");
  expect(button("次へ")).toBeUndefined();
  expect(button("回答を送る")?.disabled).toBe(true);
  act(() => radios()[0]!.click());
  act(() => { vi.advanceTimersByTime(200); });
  expect(text(".trial-request__progress")).toBe("3/3");
  act(() => button("回答を送る")!.click());
  expect(answers).toEqual([{ decision: "respond", answers: { q0: ["乙 0"], q1: ["自由な回答"], q2: ["甲 2"] } }]);
});

it("C3f1 step 7 picks a choice with a digit key inside the panel, not while typing", () => {
  vi.useFakeTimers();
  show(questions(2));
  const panel = host.querySelector<HTMLElement>(".trial-conversation__request")!;
  const press = (target: HTMLElement, key: string, init: KeyboardEventInit = {}) =>
    act(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init })); });
  press(panel, "3");
  press(panel, "2", { ctrlKey: true });
  expect(radios().map(item => item.checked)).toEqual([false, false]);
  press(panel, "2");
  expect(radios().map(item => item.checked)).toEqual([false, true]);
  act(() => { vi.advanceTimersByTime(200); });
  expect(text(".trial-request__progress")).toBe("2/2");
  act(() => button("その他")!.click());
  press(host.querySelector("textarea")!, "1");
  expect(radios().map(item => item.checked)).toEqual([false, false]);
  press(panel, "1");
  expect(radios().map(item => item.checked)).toEqual([true, false]);
});

it("C3f1 step 7 keeps a single question as one page with its submit", () => {
  show(questions(1));
  expect(host.querySelector(".trial-request__progress")).toBeNull();
  expect(button("回答を送る")?.disabled).toBe(true);
  act(() => radios()[0]!.click());
  expect(button("回答を送る")?.disabled).toBe(false);
  act(() => button("回答しない")!.click());
  expect(answers).toEqual([{ decision: "decline" }]);
});

it("C3f1 step 7 styles the panels only inside the conversation view", () => {
  const css = readFileSync("src/components/terminal/TrialConversation.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [...css.matchAll(/([^{}]*\.trial-request__[a-z]+[^{}]*)\{([^{}]*)\}/g)];
  expect(rules.length).toBeGreaterThanOrEqual(6);
  for (const [, selector] of rules) {
    for (const part of selector!.split(",")) expect(part.trim().startsWith("[data-trial-conversation] "), part).toBe(true);
  }
  const body = (name: string) => rules.find(([, selector]) => selector!.trim().endsWith(name))?.[2] ?? "";
  expect(body(".trial-request__detail")).toContain("max-height: 10rem;");
  expect(body(".trial-request__waiting")).toContain("color: var(--status-waiting);");
});
