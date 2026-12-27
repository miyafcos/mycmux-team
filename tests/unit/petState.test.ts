// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aggregatePetTier, classifyPetTier, petSpriteStateFor,
  PET_DEMOTE_HOLD_MS,
  type PetTier,
} from "../../src/lib/petState";
import PetSprite from "../../src/components/workspace/PetSprite";
import type { Seat } from "../../src/lib/seat";
import { sampleSeat } from "../helpers/sampleSeat";
import { useTerminalObservationStore } from "../../src/stores/terminalObservationStore";

const tiers: PetTier[] = ["calling", "stuck", "working", "ready", "resting"];

describe("pet classification contract", () => {
  it.each(["web", "browser", "online"] as const)("%s rests whatever a seat says", (tabType) => {
    expect(classifyPetTier({ tabType, seat: sampleSeat("needs_answer") })).toBe("resting");
  });
  it.each<[string, Seat | undefined, PetTier]>([
    ["no seat yet", undefined, "resting"],
    ["a question", sampleSeat("needs_answer"), "calling"],
    ["an error", sampleSeat("error"), "stuck"],
    ["cut off in the middle", sampleSeat("cut"), "stuck"],
    ["the usage limit", sampleSeat("limit"), "stuck"],
    ["a reply being written", sampleSeat("working"), "working"],
    ["work left after the reply", sampleSeat("background"), "working"],
    ["a finished reply nobody opened", sampleSeat("ended", { review: true }), "ready"],
    ["a finished reply already opened", sampleSeat("ended"), "resting"],
    ["waiting for a first word", sampleSeat("idle"), "resting"],
    ["a finished process", sampleSeat("stopped"), "resting"],
    ["an unknown kind that waits for a person", sampleSeat("unknown", { needs_you: true }), "calling"],
    ["unknown", sampleSeat("unknown"), "resting"],
    ["a sleeping tab", sampleSeat("working", { dormant: true }), "resting"],
    ["a tab marked done", sampleSeat("needs_answer", { done_marked: true }), "resting"],
  ])("%s", (_name, seat, expected) => {
    expect(classifyPetTier({ seat })).toBe(expected);
  });

  it.each(tiers.flatMap((left, i) => tiers.map((right, j) => [left, right, tiers[Math.min(i, j)]] as const)))(
    "aggregates %s + %s as %s", (left, right, expected) => {
      expect(aggregatePetTier([left, right])).toBe(expected);
    },
  );
  it("rests with no tabs", () => expect(aggregatePetTier([])).toBe("resting"));
  it.each(tiers)("maps %s to its sprite state", (tier) => expect(petSpriteStateFor(tier)).toBe(tier));
});

describe("displayed pet transitions", () => {
  let root: Root;
  let container: HTMLDivElement;
  function render(state: PetTier) {
    act(() => root.render(createElement(PetSprite, { atlasUrl: "pet.webp", state, height: 208 })));
  }
  const row = () => Math.abs(Number((container.firstElementChild as HTMLElement).style.getPropertyValue("--pet-row-offset").replace("px", "")) / 208);
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  it.each(["resting", "ready"] as const)("holds working -> %s for exactly 3 seconds", (target) => {
    render("working");
    render(target);
    expect(row()).toBe(7);
    act(() => vi.advanceTimersByTime(PET_DEMOTE_HOLD_MS - 1));
    expect(row()).toBe(7);
    act(() => vi.advanceTimersByTime(1));
    expect(row()).toBe(target === "resting" ? 0 : 8);
  });
  it.each(["resting", "ready", "calling", "stuck"] as const)("%s -> working is immediate", (from) => {
    render(from);
    render("working");
    expect(row()).toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["calling", "stuck"] as const)("%s interrupts a pending demotion immediately", (target) => {
    render("working");
    render("resting");
    act(() => vi.advanceTimersByTime(2_000));
    render(target);
    expect(row()).toBe(target === "calling" ? 6 : 5);
    expect(vi.getTimerCount()).toBe(0);
    act(() => vi.advanceTimersByTime(3_000));
    expect(row()).toBe(target === "calling" ? 6 : 5);
  });
  it.each(["ready", "calling", "stuck"] as const)("%s -> resting is immediate", (from) => {
    render(from);
    render("resting");
    expect(row()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cancels a demotion when work resumes", () => {
    render("working");
    render("resting");
    act(() => vi.advanceTimersByTime(2_000));
    render("working");
    act(() => vi.advanceTimersByTime(3_000));
    expect(row()).toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("cleans the demotion timer on unmount", () => {
    render("working");
    render("resting");
    act(() => root.render(null));
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("terminal observation subscription", () => {
  it("publishes mount, switch, remount and close without mutating snapshots", () => {
    const store = useTerminalObservationStore;
    store.setState({ observed: new Set() });
    const notified = vi.fn();
    const unsubscribe = store.subscribe(notified);
    const initial = store.getState().observed;
    store.getState().markObserved("a");
    const mounted = store.getState().observed;
    store.getState().markObserved("a");
    expect(notified).toHaveBeenCalledTimes(1);
    store.getState().markUnobserved("a");
    store.getState().markObserved("b");
    expect([...store.getState().observed]).toEqual(["b"]);
    store.getState().markUnobserved("b");
    store.getState().markObserved("a");
    store.getState().markUnobserved("a");
    store.getState().markUnobserved("a");
    expect(notified).toHaveBeenCalledTimes(6);
    expect([...initial]).toEqual([]);
    expect([...mounted]).toEqual(["a"]);
    expect([...store.getState().observed]).toEqual([]);
    unsubscribe();
  });
});
