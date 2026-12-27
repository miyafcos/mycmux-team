// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrialTranscript, type TrialTranscriptProps } from "../../src/components/dashboard/TrialTranscript";
import * as work from "../../src/lib/trialWorkLog";
import * as markdown from "../../src/components/dashboard/TrialMarkdown";
import type { TrialItem } from "../../src/lib/agentWireConversation";

let host: HTMLElement;
let root: Root;
const t0 = 123456000;
const message = (turn: string, id: string, text: string): TrialItem => ({
  id: JSON.stringify([turn, id]), role: "assistant", position: id, sequence: id,
  title: "", text, details: [], complete: true, truncated: false,
});
const step = (turn: string, id: string, text: string, status = "completed"): TrialItem => ({
  ...message(turn, id, ""), role: "detail", title: "コマンド", details: [text], complete: status !== "inProgress",
  tool: { kind: "command", command: text, status, exitCode: null, paths: [] },
});
const running = { turning: true, activeTurnId: "a", turnTimes: { a: { start: t0 } } };
const rows = [message("a", "1", "確認します。"), step("a", "2", "Get-Date"), step("a", "3", "Get-Location"),
  step("a", "4", "declined", "declined"), step("a", "5", "failed", "failed"), message("a", "6", "確認できました。")];
const props = { history: [], omitted: false, items: rows };
const draw = (extra: Partial<TrialTranscriptProps>) => act(() => root.render(<TrialTranscript {...props} {...extra} />));
const log = () => host.querySelector(".trial-conversation__scroll")!;
const button = () => log().querySelector<HTMLButtonElement>(".trial-turn > button")!;
const visible = (node: Element) => !node.closest("[hidden]");
const shownSteps = () => Array.from(log().querySelectorAll("article[data-trial-role=detail]")).filter(visible);
const matches = (selector: string) => Array.from(log().querySelectorAll(selector)).filter(visible).map(el => el.textContent);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: t0 + 12_300, toFake: ["Date", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  host = document.createElement("section");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("puts one live clock below every visible message, and keeps all work behind that clock after completion", () => {
  draw(running);
  expect(button().textContent).toBe("考え中 12秒");
  expect(log().lastElementChild).toBe(button().parentElement);
  expect(matches("article[data-trial-role=assistant]")).toEqual(["Codex確認します。", "Codex確認できました。"]);
  expect(shownSteps()).toHaveLength(0);
  expect(matches(".trial-fold__count, .trial-fold__declined")).toEqual([]);
  // The failures alone show while the record is closed.
  expect(matches(".trial-fold__failed")).toEqual(["失敗 1 件"]);
  act(() => vi.advanceTimersByTime(1_000));
  expect(button().textContent).toBe("考え中 13秒");
  draw({ turnEnds: { a: "completed" }, turnTimes: { a: { start: t0, end: t0 + 200_000, pausedMs: 8000 } } });
  expect(button().textContent).toBe("かかった時間 3分12秒");
  expect(shownSteps()).toHaveLength(0);
  act(() => button().click());
  expect(button().getAttribute("aria-expanded")).toBe("true");
  expect(matches(".trial-fold__failed")).toContain("失敗 1 件");
  expect(matches(".trial-fold__declined")).toContain("許可しなかった操作 1 件");
  expect(matches(".trial-work > button")).toContain("コマンド 2 件 · Get-Date");
  act(() => log().querySelector<HTMLButtonElement>(".trial-work > button")!.click());
  expect(shownSteps()).toHaveLength(4);
  act(() => button().click());
  expect(shownSteps()).toHaveLength(0);
});

it("never makes an empty reply clock clickable and keeps it while the first words have not arrived", () => {
  draw({ ...running, items: [] });
  expect(log().textContent).toBe("考え中 12秒");
  expect(log().querySelector("button")).toBeNull();
  draw({ items: [rows[0]!], turnTimes: { a: { start: 0, end: 60_300 } } });
  expect(log().lastElementChild?.textContent).toBe("かかった時間 1分00秒");
  expect(log().querySelector("button")).toBeNull();
  draw({ items: [rows[0]!] });
  expect(log().lastElementChild?.tagName).toBe("ARTICLE");
});

it("uses no invented time after reconnecting and leaves a plan outside the work record", () => {
  const plan = { ...step("a", "7", "手順を確認"), title: "計画", tool: undefined };
  draw({ items: [...rows, plan], activeTurnId: "a", turning: true });
  expect(button().textContent).toBe("考え中");
  expect(shownSteps().map(n => n.textContent)).toEqual([expect.stringContaining("手順を確認")]);
  draw({ ...props, turnTimes: { a: { start: t0 } }, lastTurn: { turnId: "a", status: "interrupted" } });
  expect(button().textContent).toBe("作業の記録");
  expect(log().querySelector("[data-reply-elapsed]")).toBeNull();
});

it("pauses for an answer and resumes with only actual work time counted", () => {
  draw({ ...running, turning: false, waiting: true, turnTimes: { a: { start: t0, pausedAt: t0 + 5_000 } } });
  expect(button().textContent).toBe("返答待ち");
  act(() => vi.advanceTimersByTime(120_000));
  expect(button().textContent).toBe("返答待ち");
  draw({ ...running, turnTimes: { a: { start: t0, pausedMs: 127_300 } } });
  expect(button().textContent).toBe("考え中 5秒");
});

it("places elapsed time below its reply even when another turn begins, and search reveals the exact command", () => {
  draw({ ...running, items: [step("prev", "1", "git status"), message("prev", "2", "前の返事"), ...rows],
    turnTimes: { ...running.turnTimes, prev: { start: 100, end: 3910 } } });
  expect(matches(".trial-turn > button")).toEqual(["かかった時間 3秒", "考え中 12秒"]);
  expect(log().children[1]?.textContent).toContain("かかった時間 3秒");
  const input = host.querySelector("input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Get-Location");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const hit = log().querySelector("[data-search-hit=true]")!;
  expect(hit.closest("[hidden]")).toBeNull();
  expect(hit.querySelector("details")?.open).toBe(true);
  expect(hit.textContent).toContain("Get-Location");
  expect(button().getAttribute("aria-expanded")).toBe("false");
});

it("only ticks three visible active clocks among six columns and leaves the conversation DOM in place", () => {
  const stamps = vi.spyOn(work, "formatTrialDuration");
  const body = vi.spyOn(markdown, "TrialMarkdown");
  const render = (hidden: boolean) => act(() => root.render(<>{Array.from({ length: 6 }, (_, index) =>
    <TrialTranscript key={index} {...props} {...(index < 3 ? running : {})} visible={!(hidden && index === 0)} />)}</>));
  render(false);
  const articles = [...host.querySelectorAll("article")];
  const changes: MutationRecord[] = [];
  const observer = new MutationObserver(records => changes.push(...records));
  observer.observe(host, { childList: true, characterData: true, subtree: true });
  expect(body).toHaveBeenCalled();
  body.mockClear();
  stamps.mockClear();
  for (let sec = 0; sec < 3; sec++) act(() => vi.advanceTimersByTime(1_000));
  expect(stamps).toHaveBeenCalledTimes(9);
  expect(body).not.toHaveBeenCalled();
  expect(Array.from(host.querySelectorAll("[data-reply-elapsed]"), el => el.textContent)).toEqual([" 15秒", " 15秒", " 15秒"]);
  const changed = [...changes, ...observer.takeRecords()];
  observer.disconnect();
  expect(changed.length).toBe(9);
  expect(changed.every(record => record.target.parentElement?.hasAttribute("data-reply-elapsed"))).toBe(true);
  expect([...host.querySelectorAll("article")].every((n, i) => n === articles[i])).toBe(true);
  render(true);
  act(() => vi.advanceTimersByTime(62_000));
  expect(button().textContent).toBe("考え中 15秒");
  render(false);
  expect(button().textContent).toBe("考え中 1分17秒");
});
