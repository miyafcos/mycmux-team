// The scenes and the made-up 4 hours of the design sample, plus what the sample does not cover.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  canShowName, createSchedule, namingPriority, nextCall, onAnswer, onFail, onNotSent, onPress, onRedoAll, onStartup, onText, rekey, remove,
  reviewAt, RULES, turnOff, turnOn, wakeAt, type NameResult, type Schedule,
} from "../../src/lib/autoNameAiSchedule";
import sampleCalls from "../fixtures/tab_name_schedule_calls.json";
import restartCalls from "../fixtures/tab_name_schedule_restart_calls.json";

const all = (ids: string[], result: NameResult) => new Map(ids.map(id => [id, result]));
const ids = (s: Schedule, now: number, options?: Parameters<typeof nextCall>[2]) => nextCall(s, now, options)?.ids ?? null;

describe("scenes", () => {
  it("asks for the first message, the third, after a long pause and on a press", () => {
    const s = createSchedule();
    onText(s, 0, "a");
    expect(ids(s, 4.9)).toBeNull();
    expect(ids(s, 5)).toEqual(["a"]); onAnswer(s, 20, all(["a"], "ok"));
    onText(s, 100, "a"); expect(ids(s, 200)).toBeNull();
    onText(s, 300, "a"); expect(ids(s, 604)).toBeNull();
    expect(ids(s, 605)).toEqual(["a"]); onAnswer(s, 620, all(["a"], "same"));
    onText(s, 5000, "a"); expect(ids(s, 5005)).toEqual(["a"]); onAnswer(s, 5020, all(["a"], "ok"));
    onPress(s, "a"); expect(ids(s, 5030)).toEqual(["a"]);
    expect(onAnswer(s, 5040, all(["a"], "ok"))).toEqual([{ id: "a", ok: true }]);
  });

  it("asks again at the next message when the work was unclear", () => {
    const s = createSchedule();
    onText(s, 0, "a"); nextCall(s, 10); onAnswer(s, 20, all(["a"], "unknown")); expect(ids(s, 30)).toBeNull();
    onText(s, 40, "a"); expect(ids(s, 45)).toEqual(["a"]);
    const t = createSchedule();
    onText(t, 0, "a"); nextCall(t, 5); onText(t, 8, "a"); onAnswer(t, 15, all(["a"], "unknown"));
    expect(ids(t, 15)).toEqual(["a"]);
  });

  it("asks only once more about a name that cannot be used, and one call at a time", () => {
    const s = createSchedule();
    onText(s, 0, "a"); nextCall(s, 10); onAnswer(s, 20, all(["a"], "bad"));
    expect(nextCall(s, 20)?.ranks).toEqual([1]); onAnswer(s, 40, all(["a"], "bad")); expect(ids(s, 9999)).toBeNull();
    const t = createSchedule();
    onText(t, 0, "a"); nextCall(t, 10); onText(t, 11, "b"); expect(ids(t, 25)).toBeNull();
    onAnswer(t, 30, all(["a"], "ok")); expect(ids(t, 30)).toEqual(["b"]);
  });

  it("rests after three failures and still takes a press", () => {
    const s = createSchedule();
    onText(s, 0, "a");
    for (const at of [10, 90, 170]) { expect(nextCall(s, at)).not.toBeNull(); onFail(s, at + 20); expect(ids(s, at + 79)).toBeNull(); }
    expect(ids(s, 170 + 20 + 1799)).toBeNull();
    onPress(s, "z"); expect(ids(s, 500)).toEqual(["z"]);
    expect(onFail(s, 520)).toEqual([{ id: "z", ok: false, reason: "failed" }]);
    expect(ids(s, 521)).toBeNull();
    onPress(s, "a"); expect(ids(s, 530)).toEqual(["a"]); onFail(s, 520);
    expect(ids(s, 520 + 1800)).toEqual(["a"]); onFail(s, 2340); expect(ids(s, 2340 + 1799)).toBeNull();
  });

  it("reselects a waiting batch by priority when a sweep holds the cross-window slot", () => {
    const s = createSchedule();
    onStartup(s, 0, [{ id: "old", named: false, count: 1 }]);
    expect(namingPriority(nextCall(s, 30)!.ranks)).toBe("background");
    onNotSent(s, 30, 0);
    onText(s, 30, "new");
    const mixed = nextCall(s, 31)!;
    expect(mixed.ids).toEqual(["new", "old"]);
    expect(namingPriority(mixed.ranks)).toBe("urgent");
    onAnswer(s, 49, new Map([["new", "bad"], ["old", "ok"]]));
    const retry = nextCall(s, 49)!;
    expect(retry.ids).toEqual(["new"]);
    expect(namingPriority(retry.ranks)).toBe("urgent");
    onNotSent(s, 49, 0);
    onPress(s, "pressed");
    expect(nextCall(s, 50)?.ids).toEqual(["pressed", "new"]);
  });

  it("waits for memory and the switches", () => {
    const s = createSchedule();
    onText(s, 0, "a");
    expect(ids(s, 10, { freeGb: 0.9 })).toBeNull();
    expect(wakeAt(s)).toBe(40);
    expect(ids(s, 10, { on: false })).toBeNull();
    expect(ids(s, 11)).toEqual(["a"]);
  });

  it("puts a new message before the naming after a start", () => {
    const s = createSchedule();
    onStartup(s, 0, Array.from({ length: 45 }, (_, i) => ({ id: `t${i}`, named: false, count: 1 })));
    expect(ids(s, 29)).toBeNull();
    onText(s, 31, "new");
    expect(ids(s, 32)).toEqual(["new", "t0", "t1", "t2", "t3", "t4", "t5", "t6"]);
  });

  it("holds a new name while the user is typing or using the list", () => {
    expect(canShowName({ composing: true })).toBe(false);
    expect(canShowName({ sinceKey: 0.5 })).toBe(false);
    expect(canShowName({ sinceListMouse: 3 })).toBe(false);
    expect(canShowName({ renaming: true })).toBe(false);
    expect(canShowName({ sinceKey: 1, sinceListMouse: 5 })).toBe(true);
  });
});

describe("what the sample does not cover", () => {
  it("keeps the gap and the long-pause look across a restart", () => {
    const s = createSchedule();
    onStartup(s, 100_000, [
      { id: "idle", named: true, count: 5, textAt: 100_000 - 3000, askedAt: 100_000 - 3000 },
      { id: "recent", named: true, count: 2, textAt: 99_900, askedAt: 99_900 },
    ]);
    onText(s, 100_000, "idle"); onText(s, 100_000, "recent");
    expect(ids(s, 100_005)).toEqual(["idle"]); onAnswer(s, 100_010, all(["idle"], "ok"));
    expect(ids(s, 100_499)).toBeNull();
    expect(ids(s, 100_500)).toEqual(["recent"]);
  });

  it("restores future reviews on time and overdue reviews in startup order, respecting the gap", () => {
    const s = createSchedule();
    onStartup(s, 1000, [
      { id: "recent", named: true, count: 3, reviewAt: 950 },
      { id: "unnamed", named: false, count: 1, reviewAt: 1001 },
      { id: "older", named: true, count: 8, reviewAt: 700 },
      { id: "future", named: true, count: 4, reviewAt: 1012 },
      { id: "gap", named: true, count: 3, askedAt: 900, reviewAt: 1010 },
      { id: "none", named: true, count: 3, reviewAt: 0 },
      { id: "legacy", named: true, count: 3 },
      { id: "already-asked", named: true, count: 3, reviewAt: 800, askedAt: 820 },
    ]);
    expect(wakeAt(s)).toBe(1012);
    expect(nextCall(s, 1012)).toEqual({ ids: ["future"], ranks: [3] });
    onAnswer(s, 1020, all(["future"], "same"));
    expect(wakeAt(s)).toBe(1030);
    const startup = ["recent", "unnamed", "older"];
    expect(nextCall(s, 1031)).toEqual({ ids: startup, ranks: [4, 4, 4] });
    onAnswer(s, 1040, all(startup, "ok"));
    expect(wakeAt(s)).toBe(1500);
    expect(ids(s, 1500)).toEqual(["gap"]);
    onAnswer(s, 1510, all(["gap"], "ok"));
    expect(wakeAt(s)).toBe(Infinity);
  });

  it("asks nothing about a conversation without a message", () => {
    const s = createSchedule();
    onStartup(s, 0, [{ id: "empty", named: false, count: 0 }]);
    expect(ids(s, 100)).toBeNull();
    onText(s, 100, "empty"); expect(ids(s, 105)).toEqual(["empty"]);
  });

  it("keeps the requested order of a settings batch when the caller has to yield", () => {
    const s = createSchedule();
    const idsByAge = Array.from({ length: 9 }, (_, i) => "t" + i);
    onStartup(s, 0, idsByAge.map(id => ({ id, named: true, count: 1 })));
    const newest = [...idsByAge].reverse();
    onRedoAll(s, 100, newest);
    expect(ids(s, 100)).toEqual(newest.slice(0, 8));
    onNotSent(s, 100, 0);
    expect(ids(s, 101)).toEqual(newest.slice(0, 8));
  });

  it("does not let the settings button hold up a new conversation or lose what failed", () => {
    const s = createSchedule(), old = Array.from({ length: 45 }, (_, i) => `t${i}`);
    onStartup(s, 0, old.map(id => ({ id, named: true, count: 4 })));
    onRedoAll(s, 100, old);
    expect(ids(s, 100)).toHaveLength(8);
    onText(s, 101, "new");
    expect(onFail(s, 120)).toEqual([]);
    expect(ids(s, 180)?.[0]).toBe("new");
    onAnswer(s, 190, all(s.busy!.ids, "ok"));
    let now = 190;
    const seen = new Set<string>();
    for (let call = nextCall(s, now); call; call = nextCall(s, now)) {
      call.ids.forEach(id => seen.add(id));
      onAnswer(s, now += 10, all(call.ids, "ok"));
    }
    expect(old.every(id => seen.has(id) || !s.tabs.get(id)!.redo)).toBe(true);
    expect([...s.tabs.values()].some(tab => tab.due || tab.redo)).toBe(false);
  });

  it("ends every press in a name or a reason", () => {
    const s = createSchedule();
    onPress(s, "a"); nextCall(s, 0);
    expect(onAnswer(s, 1, all(["a"], "bad"))).toEqual([]);
    expect(nextCall(s, 1)?.ids).toEqual(["a"]);
    expect(s.tabs.get("a")!.manual).toBe(true);
    expect(onAnswer(s, 2, all(["a"], "bad"))).toEqual([{ id: "a", ok: false, reason: "rules" }]);
    onPress(s, "a"); nextCall(s, 3);
    expect(onAnswer(s, 4, all(["a"], "unknown"))).toEqual([{ id: "a", ok: false, reason: "unknown" }]);
  });

  it("does not repeat a press whose second try failed, and keeps the earlier plan", () => {
    const s = createSchedule();
    onText(s, 0, "a"); nextCall(s, 5); onAnswer(s, 6, all(["a"], "ok"));
    onText(s, 10, "a"); onText(s, 11, "a");
    onPress(s, "a"); nextCall(s, 12); onAnswer(s, 13, all(["a"], "bad"));
    nextCall(s, 13);
    expect(onFail(s, 33)).toEqual([{ id: "a", ok: false, reason: "failed" }]);
    expect(s.tabs.get("a")!.due).toEqual({ at: 605, rank: 3 });
    expect(ids(s, 604)).toBeNull();
    expect(ids(s, 605)).toEqual(["a"]);
  });

  it("drops the waiting and the reply in flight when switched off", () => {
    const s = createSchedule();
    onText(s, 0, "a"); nextCall(s, 5); onPress(s, "b"); onText(s, 6, "c");
    turnOff(s);
    expect(onAnswer(s, 20, all(["a"], "ok"))).toEqual([]);
    expect(s.tabs.get("a")!.named).toBe(false);
    expect(ids(s, 10_000)).toBeNull();
  });

  it("names what has no name once it is switched on again", () => {
    const s = createSchedule();
    onText(s, 0, "a"); nextCall(s, 5); turnOff(s); onAnswer(s, 20, all(["a"], "ok"));
    onText(s, 30, "a");
    expect(ids(s, 40)).toEqual(["a"]);
    const t = createSchedule();
    onStartup(t, 0, [{ id: "old", named: false, count: 2 }, { id: "kept", named: true, count: 4 }]);
    turnOff(t);
    expect(ids(t, 100)).toBeNull();
    turnOn(t, 100);
    expect(ids(t, 100)).toEqual(["old"]);
  });

  it("keeps a press of the settings button made while the conversation is being asked", () => {
    const s = createSchedule();
    onStartup(s, 0, [{ id: "a", named: false, count: 1 }]);
    nextCall(s, 30); onRedoAll(s, 31, ["a"]);
    onAnswer(s, 40, all(["a"], "ok"));
    expect(s.tabs.get("a")!.redo).toBe(true);
    expect(ids(s, 40)).toEqual(["a"]);
    onAnswer(s, 50, all(["a"], "ok"));
    expect(s.tabs.get("a")!.redo).toBe(false);
  });

  const reopened = (count: number) => {
    const s = createSchedule();
    onStartup(s, 1000, [{ id: "c", named: true, count, textAt: 900, askedAt: 900 }]);
    return s;
  };

  it("does not replace a known conversation with what was counted on its tab", () => {
    const s = reopened(9);
    onText(s, 1000, "tab"); rekey(s, "tab", "c");
    expect([...s.tabs.keys()]).toEqual(["c"]);
    expect(s.tabs.get("c")).toMatchObject({ named: true, count: 10, textAt: 1000, askedAt: 900, due: null });
    expect(ids(s, 2000)).toBeNull();
  });

  it("drops the reply about a tab whose conversation already has a name, and keeps the gap", () => {
    const s = reopened(7);
    onText(s, 1000, "tab");
    expect(ids(s, 1005)).toEqual(["tab"]);
    rekey(s, "tab", "c");
    expect(onAnswer(s, 1010, all(["tab"], "bad"))).toEqual([]);
    expect(ids(s, 1499)).toBeNull();
    expect(ids(s, 1500)).toEqual(["c"]);
    const t = reopened(9);
    onPress(t, "tab"); nextCall(t, 1000); rekey(t, "tab", "c");
    expect(onAnswer(t, 1001, all(["tab"], "ok"))).toEqual([]);
    expect(nextCall(t, 1001)).toEqual({ ids: ["c"], ranks: [0] });
  });

  it("follows a conversation whose number arrives late, and forgets a closed tab", () => {
    const s = createSchedule();
    onText(s, 0, "tab-1"); onText(s, 0, "tab-2"); nextCall(s, 5);
    rekey(s, "tab-1", "talk-1"); remove(s, "tab-2");
    // The reply is still keyed by what was asked.
    onAnswer(s, 20, all(["tab-1", "tab-2"], "ok"));
    expect([...s.tabs.keys()]).toEqual(["talk-1"]);
    expect(s.tabs.get("talk-1")!.named).toBe(true);
  });
});

// ---- the made-up 4 hours ----

function random(seed: number) {
  return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

interface Call { at: number; end: number; freeGb: number; ids: string[]; ranks: number[]; failed?: boolean; results?: Map<string, NameResult> }
interface Event { at: number; kind: "text" | "press" | "memory"; id: string }
const inside = (list: number[][], t: number) => list.some(([a, b]) => t >= a && t < b);

function simulate(seed: number, healthy: boolean, restart = false) {
  const rnd = random(seed), calls: Call[] = [], END = 4 * 3600, QUIET = 3 * 3600;
  let s = createSchedule(), restarted = false;
  const texts: { id: string; at: number }[] = [], presses: { id: string; at: number }[] = [];
  const events: Event[] = [], add = (at: number, kind: Event["kind"], id = "") => events.push({ at, kind, id });
  const old = Array.from({ length: 45 }, (_, i) => ({ id: `o${i}`, named: rnd() < (seed % 3 ? 0.8 : 0), count: 1 + Math.floor(rnd() * 12) }));
  onStartup(s, 0, old);
  for (let i = 0; i < 25; i++) { let at = rnd() * END; const n = 1 + Math.floor(rnd() * 14); for (let k = 0; k < n && at < END; k++) { add(at, "text", `n${i}`); at += rnd() < 0.15 ? 1800 + rnd() * 1800 : 5 + rnd() * 500; } }
  for (let i = 0; i < 12; i++) add(rnd() * END, "text", `o${Math.floor(rnd() * 45)}`);
  if (seed % 2) { const at = rnd() * END; for (let i = 0; i < 8; i++) add(at + rnd() * 5, "text", `c${i}`); }
  for (let i = 0; i < 4; i++) add(rnd() * END, "press", `o${Math.floor(rnd() * 45)}`);
  const down = healthy ? [] : [[2000 + rnd() * 3000, 0], [9000 + rnd() * 2000, 0]].map(([a]) => [a, a + 300 + rnd() * 5000]);
  const low = healthy ? [] : [[rnd() * 5000, 0]].map(([a]) => [a, a + 1200]);
  for (const [a, b] of low) { add(a, "memory"); add(b, "memory"); }
  events.sort((a, b) => a.at - b.at);
  let now = 0, k = 0, end = Infinity, ok = true;
  while (now < END + QUIET) {
    const next = Math.min(events[k]?.at ?? Infinity, end, Math.max(now, wakeAt(s)));
    if (next === Infinity) break;
    now = next;
    if (end <= now) {
      const call = calls[calls.length - 1];
      end = Infinity;
      if (!ok) { call.failed = true; onFail(s, now); }
      else {
        call.results = new Map(call.ids.map(id => { const x = rnd(); return [id, x < 0.08 ? "bad" : x < 0.16 ? "unknown" : x < 0.4 ? "same" : "ok"] as [string, NameResult]; }));
        onAnswer(s, now, call.results);
      }
    }
    while (events[k]?.at <= now) {
      const e = events[k++];
      if (e.kind === "text") { onText(s, now, e.id); texts.push({ id: e.id, at: now }); }
      if (e.kind === "press") { onPress(s, e.id); presses.push({ id: e.id, at: now }); }
    }
    // Restart between calls with a real review still waiting. Only the stored fields survive.
    if (restart && !restarted && now >= 600 && !s.busy && !s.fails && !inside(low, now)) {
      const tabs = [...s.tabs.values()];
      if (tabs.every(t => !t.pressed && !t.reasked && (!t.due || t.due.at > now))
        && tabs.some(t => t.named && t.due?.rank === 3 && t.due.at > now + 30)) {
        const saved = [...s.tabs].map(([id, t]) => ({
          id, named: t.named, count: t.count, textAt: t.textAt, askedAt: t.askedAt, reviewAt: reviewAt(t),
        })).sort((a, b) => (b.textAt ?? 0) - (a.textAt ?? 0));
        s = createSchedule();
        onStartup(s, now, saved);
        restarted = true;
      }
    }
    const freeGb = inside(low, now) ? 0.6 : 4, got = nextCall(s, now, { freeGb });
    if (got) { ok = !inside(down, now); end = now + (ok ? 4 + rnd() * 16 : 20); calls.push({ at: now, end, freeGb, ...got }); }
    else if (end === Infinity && wakeAt(s) <= now) throw new Error("something to ask is not asked");
  }
  return { s, calls, texts, presses, old, restarted };
}

/** The rules the record breaks. */
function check(run: ReturnType<typeof simulate>, healthy: boolean): string[] {
  const { calls, texts, presses, old, s } = run, r = RULES, broken = new Set<string>();
  const byTab = new Map<string, (Call & { rank: number; result?: NameResult })[]>();
  for (const c of calls) c.ids.forEach((id, i) => (byTab.get(id) ?? byTab.set(id, []).get(id)!).push({ ...c, rank: c.ranks[i], result: c.results?.get(id) }));
  calls.forEach((c, i) => {
    if (i && c.at < calls[i - 1].end) broken.add("two calls at once");
    if (c.ids.length > r.perCall || new Set(c.ids).size !== c.ids.length) broken.add("more than 8 in a call");
    if (c.freeGb < r.minFreeGb) broken.add("asked with little memory");
    if (i >= 3 && calls.slice(i - 3, i).every(x => x.failed) && c.at < calls[i - 1].end + r.pause && c.ranks.some(rank => rank !== 0)) broken.add("asked while resting");
  });
  for (const [id, asks] of byTab) {
    const mine = texts.filter(t => t.id === id), start = old.find(o => o.id === id);
    asks.forEach((a, i) => {
      const before = asks.slice(0, i).filter(x => !x.failed).at(-1);
      if (a.rank === 3 && before && a.at < before.at + r.minGap - 0.001) broken.add("looked again within 10 minutes");
      if (a.rank === 1 && asks[i - 1]?.rank === 1 && asks[i - 1].result === "bad" && !asks[i - 1].failed) broken.add("asked a third time");
    });
    if (!start?.named && !asks.some(a => !a.failed)) broken.add("left failed");
    const answered = asks.filter(a => !a.failed), reasks = answered.filter(a => a.result === "bad").length, unknowns = answered.filter(a => a.result === "unknown").length;
    let count = start?.count ?? 0, last: number | null = null, due = 0;
    for (const t of mine) { count++; if (count === 3 || (count > 3 && (count - 3) % 5 === 0) || (last !== null && t.at - last >= r.idleGap)) due++; last = t.at; }
    if (answered.length > 1 + due + reasks + unknowns + presses.filter(p => p.id === id).length) broken.add("asked without a reason");
    if (!healthy) continue;
    if (!start && mine.length) {
      const first = answered[0], wait = first.end - mine[0].at;
      if (wait > 40.001) broken.add("first name after 40 seconds");
      if (!calls.some(c => c.at < first.at && c.end > mine[0].at) && wait > 25.001) broken.add("first name after 25 seconds with nothing else running");
      if (first.result === "bad" && answered[1] && answered[1].end - mine[0].at > 60.001) broken.add("second try after 60 seconds");
    }
    if (start && !start.named && asks[0].end > 300) broken.add("over 5 minutes after the start");
    count = start?.count ?? 0; last = null;
    for (const t of mine) {
      count++;
      const idle: boolean = last !== null && t.at - last >= r.idleGap;
      last = t.at;
      if (!(count === 3 || (count > 3 && (count - 3) % 5 === 0) || idle)) continue;
      const after = asks.find(a => a.at >= t.at), prev = asks.filter(a => a.at < t.at).at(-1);
      if (!after) { broken.add("a look was lost"); continue; }
      if (after.at - Math.max(t.at + r.batchWait, (prev?.at ?? -Infinity) + r.minGap) > 60) broken.add("a look was late");
    }
    const lastText = mine.at(-1), lastAsk = answered.at(-1);
    if (!start?.named && lastText && lastAsk && lastAsk.result === "unknown" && lastAsk.at < lastText.at && answered.every(a => a.result === "unknown" || a.result === "bad") && unknowns <= r.unknownMax) broken.add("unclear work not asked at the next message");
  }
  for (const t of texts) if (!byTab.has(t.id) && !old.find(o => o.id === t.id)) broken.add("never asked");
  for (const o of old) if (!o.named && !byTab.has(o.id)) broken.add("never asked");
  for (const p of presses) if (!calls.some(c => c.at >= p.at && c.ids.includes(p.id) && c.at <= p.at + (healthy ? 25 : Infinity))) broken.add("a press not asked");
  if ([...s.tabs.values()].some(tab => tab.due || tab.pressed || tab.manual)) broken.add("plans left over");
  return [...broken];
}

describe("the made-up 4 hours, 300 ways", () => {
  function compare(seed: number, restart: boolean, expected: Record<string, string>) {
    const healthy = seed % 5 !== 0, run = simulate(seed, healthy, restart);
    expect(run.restarted, `seed ${seed}`).toBe(restart);
    expect(check(run, healthy), `seed ${seed}`).toEqual([]);
    const digest = createHash("sha256").update(JSON.stringify(run.calls.map(c => [c.at, c.ids, c.ranks]))).digest("hex").slice(0, 16);
    expect(digest, `seed ${seed}`).toBe(expected[seed]);
  }

  it("breaks no rule and calls as the design sample does", () => {
    for (let seed = 1; seed <= 300; seed++) compare(seed, false, sampleCalls);
  }, 60_000);

  it("also matches the sample with a restart in every run with failures", () => {
    for (let seed = 5; seed <= 300; seed += 5) compare(seed, true, restartCalls);
  }, 60_000);
});
