// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TrialItem } from "../../src/lib/agentWireConversation";

// C3f1 step 4 (DESIGN-C3 §8.1): T3's live text shine, its visibleAnimation (an animation runs only
// while its element is on screen, the window is visible and motion is not reduced) and AnimatedHeight.

class FakeIntersection {
  static all: FakeIntersection[] = [];
  observed = new Set<Element>();
  disconnected = false;
  constructor(public callback: IntersectionObserverCallback) { FakeIntersection.all.push(this); }
  observe(element: Element) { this.observed.add(element); }
  unobserve(element: Element) { this.observed.delete(element); }
  disconnect() { this.disconnected = true; this.observed.clear(); }
  show(element: Element, isIntersecting: boolean) {
    this.callback([{ target: element, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

let reduced = false;
const motionListeners = new Set<() => void>();
let visibility: DocumentVisibilityState = "visible";
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  FakeIntersection.all = [];
  reduced = false;
  visibility = "visible";
  vi.stubGlobal("IntersectionObserver", FakeIntersection);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return query.includes("reduce") && reduced; },
    addEventListener: (_: string, listener: () => void) => motionListeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => motionListeners.delete(listener),
  }));
  window.matchMedia = globalThis.matchMedia;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const state = (element: Element) => (element as HTMLElement).style.getPropertyValue("--visible-animation-state");

it("C3f1 step 4 runs an animation only while it is on screen, the window is visible and motion is not reduced", async () => {
  const { observeVisibleAnimation } = await import("../../src/lib/trialVisibleAnimation");
  const element = document.createElement("span");
  const stop = observeVisibleAnimation(element)!;
  expect(state(element)).toBe("paused");
  const observer = FakeIntersection.all[0]!;
  observer.show(element, true);
  expect(state(element)).toBe("running");
  visibility = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  expect(state(element)).toBe("paused");
  visibility = "visible";
  reduced = true;
  motionListeners.forEach(listener => listener());
  expect(state(element)).toBe("paused");
  reduced = false;
  motionListeners.forEach(listener => listener());
  expect(state(element)).toBe("running");
  stop();
  expect(state(element)).toBe("paused");
  expect(observer.disconnected).toBe(true);
  expect(motionListeners.size).toBe(0);
});

it("C3f1 step 4 shines the words of a turn in progress and a tool that is still running", async () => {
  const { TrialLiveText } = await import("../../src/components/terminal/TrialLiveText");
  const { TrialTranscript } = await import("../../src/components/dashboard/TrialTranscript");
  act(() => root.render(<TrialLiveText text="応答中…" />));
  const words = host.querySelector(".trial-live-shine")!;
  expect(words.textContent).toBe("応答中…");
  expect(FakeIntersection.all[0]!.observed.has(words)).toBe(true);
  // C3f1 stage review F1A-13: a tool shines only when it is running in the turn in progress, so the rows
  // carry the turn in their id and the view is told which turn that is.
  const tool = (id: string, complete: boolean): TrialItem => ({
    id: JSON.stringify(["t1", id]), position: id, sequence: id, role: "detail", title: "コマンド", text: "", details: [], complete, truncated: false,
  });
  const rows = [tool("1", true), tool("2", false)];
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} turning activeTurnId="t1" />));
  // Only the reply clock shines while its record is closed. The tool summary subscribes when shown.
  expect(Array.from(host.querySelectorAll("article"), row => row.querySelector(".trial-live-shine") !== null)).toEqual([false, false]);
  expect(host.querySelectorAll(".trial-live-shine")).toHaveLength(1);
  act(() => host.querySelector<HTMLButtonElement>("[data-trial-fold] > button")!.click());
  expect(host.querySelector(".trial-turn > button .trial-live-shine")?.textContent).toBe("考え中");
  expect(host.querySelector(".trial-work > button .trial-live-shine")).not.toBeNull();
  expect(host.querySelector("article .trial-live-shine")).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>(".trial-work > button")!.click());
  const shining = Array.from(host.querySelectorAll("article"), row => row.querySelector(".trial-live-shine") !== null);
  expect(shining).toEqual([false, true]);
  act(() => root.render(<TrialTranscript items={rows} omitted={false} history={[]} activeTurnId="t1" />));
  expect(host.querySelector(".trial-live-shine")).toBeNull();
});

it("C3f1 step 4 animates a height change and clips only while it moves", async () => {
  let resized: (() => void) | undefined;
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) {
      resized = () => callback([{ target: content, contentRect: { width: 10, height } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  let height = 40;
  let content!: HTMLElement;
  const { TrialAnimatedHeight } = await import("../../src/components/terminal/TrialAnimatedHeight");
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
  act(() => root.render(<TrialAnimatedHeight><p>本文</p></TrialAnimatedHeight>));
  const outer = host.querySelector<HTMLElement>("[data-slot=trial-animated-height]")!;
  content = outer.firstElementChild as HTMLElement;
  expect(outer.style.height).toBe("40px");
  expect(outer.style.overflow).toBe("visible");
  height = 90;
  act(() => resized!());
  expect(outer.style.height).toBe("90px");
  expect(outer.style.overflow).toBe("clip");
  const end = new Event("transitionend", { bubbles: true }) as TransitionEvent;
  Object.defineProperty(end, "propertyName", { value: "height" });
  act(() => { outer.dispatchEvent(end); });
  expect(outer.style.overflow).toBe("visible");
});

it("C3f1 step 4 keeps the shine and the height animation inside the conversation view", () => {
  const css = readFileSync("src/components/terminal/TrialConversation.css", "utf8");
  expect(css).toMatch(/@keyframes trial-live-shine\b/);
  expect(css).not.toMatch(/@keyframes (?!trial-)/);
  const shine = css.match(/@media \(prefers-reduced-motion: no-preference\) and \(forced-colors: none\)\s*\{\s*\[data-trial-conversation\] \.trial-live-shine \{[^}]*animation-play-state: var\(--visible-animation-state, paused\)/);
  expect(shine).not.toBeNull();
  // Changed in C3f1 stage review F1B-02: T3's AnimatedHeight takes Tailwind's `ease-out`, which is
  // cubic-bezier(0, 0, 0.2, 1); the CSS keyword `ease-out` is cubic-bezier(0, 0, 0.58, 1), a different curve.
  expect(css).toMatch(/\[data-trial-conversation\] \.trial-animated-height \{[^}]*transition: height 200ms cubic-bezier\(0, 0, 0\.2, 1\)/);
  expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{[^@]*\[data-trial-conversation\] \.trial-animated-height \{ transition: none; \}/);
  for (const rule of css.match(/[^{}]*\.trial-(live-shine|animated-height)[^{}]*\{/g) ?? []) {
    expect(rule.trim().startsWith("[data-trial-conversation]")).toBe(true);
  }
});
