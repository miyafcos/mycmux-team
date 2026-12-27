// When to ask the AI for which conversation's name. Times are seconds handed in
// by the caller, so this can be tested without waiting. Nothing here calls the AI.

export const RULES = {
  startWait: 30,   // after a start, before naming conversations that have no name
  batchWait: 5,    // wait for other conversations to share the call
  perCall: 8,
  minGap: 600,     // between two looks at the same conversation
  idleGap: 1800,   // a first message after this long is looked at
  unknownMax: 3,   // times a conversation of unclear work is asked without waiting
  retryWait: 60,
  failMax: 3,      // failures in a row before resting
  pause: 1800,
  minFreeGb: 1,
  blockedWait: 30, // look again this much later when a call cannot be made
};
export type Rules = typeof RULES;

// Order of asking; smaller goes first.
const PRESSED = 0, REASK = 1, FIRST = 2, REVIEW = 3, STARTUP = 4;
/** Priority shared by the windows: a sweep yields to presses, retries and new conversations. */
export type NamingPriority = "urgent" | "suggestion" | "background";
export const namingPriority = (ranks: readonly number[]): NamingPriority =>
  ranks.some(rank => rank <= FIRST) ? "urgent" : "background";

const isReviewCount = (n: number) => n === 3 || (n > 3 && (n - 3) % 5 === 0);

interface Due { at: number; rank: number; order?: number }
export interface ScheduledName {
  count: number;
  textAt: number | null;
  askedAt: number | null;
  due: Due | null;
  /** 「名前を付け直す」 was pressed and not yet asked. */
  pressed: boolean;
  /** A press is being worked on: it must end in a name or a reason. */
  manual: boolean;
  /** What was planned before the press; a failed press leaves it as it was. */
  kept: Due | null;
  /** The settings button asked for a new name. */
  redo: boolean;
  named: boolean;
  unknown: number;
  reasked: boolean;
}
interface Asked { key: string; due: Due | null; count: number; manual: boolean; redo: boolean }
export interface Schedule {
  rules: Rules;
  tabs: Map<string, ScheduledName>;
  busy: { ids: string[]; asked: Map<string, Asked>; dropped: boolean } | null;
  fails: number;
  pausedUntil: number;
  retryAt: number;
  blockedUntil: number;
}
export type NameResult = "ok" | "same" | "bad" | "unknown";
export interface PressOutcome { id: string; ok: boolean; reason?: "rules" | "unknown" | "failed" }
export interface StartingName {
  id: string; named: boolean; count?: number; textAt?: number | null; askedAt?: number | null; reviewAt?: number;
}

export const createSchedule = (rules: Rules = RULES): Schedule =>
  ({ rules, tabs: new Map(), busy: null, fails: 0, pausedUntil: -Infinity, retryAt: -Infinity, blockedUntil: -Infinity });

function tabOf(s: Schedule, id: string): ScheduledName {
  let tab = s.tabs.get(id);
  if (!tab) s.tabs.set(id, tab = { count: 0, textAt: null, askedAt: null, due: null, pressed: false, manual: false, kept: null, redo: false, named: false, unknown: 0, reasked: false });
  return tab;
}

/** One plan per conversation: the earlier time and the higher order win. */
function addDue(tab: ScheduledName, at: number, rank: number, order?: number) {
  tab.due = tab.due ? { at: Math.min(tab.due.at, at), rank: Math.min(tab.due.rank, rank) } : { at, rank };
  if (order !== undefined && tab.due.rank === STARTUP) tab.due.order = order;
}

/** Only automatic reviews survive a restart, including overdue ones in the startup queue. */
export function reviewAt(tab: ScheduledName): number {
  const due = tab.due;
  return due && (due.rank === REVIEW || (due.rank === STARTUP && tab.named && !tab.redo)) ? due.at : 0;
}

/**
 * Conversations found at a start or opened later, newest used first. The stored
 * times keep the 10-minute gap and the long-idle look working across a restart.
 */
export function onStartup(s: Schedule, now: number, list: readonly StartingName[]) {
  list.forEach(({ id, named, count = 0, textAt = null, askedAt = null, reviewAt = 0 }, i) => {
    if (s.tabs.has(id)) return;
    const tab = tabOf(s, id);
    Object.assign(tab, { named, count, textAt, askedAt });
    const startup = now + s.rules.startWait + i / 1000;
    if (named && reviewAt > (askedAt ?? 0)) {
      const overdue = reviewAt < now;
      const earliest = (askedAt ?? -Infinity) + s.rules.minGap;
      addDue(tab, Math.max(overdue ? startup : reviewAt, earliest), overdue ? STARTUP : REVIEW);
    } else if (!named && count > 0) addDue(tab, startup, STARTUP);
  });
}

/** The user or a parent agent sent one message. Call once for each. */
export function onText(s: Schedule, now: number, id: string) {
  const r = s.rules, tab = tabOf(s, id), idle = tab.textAt !== null && now - tab.textAt >= r.idleGap;
  tab.count++; tab.textAt = now;
  if (!tab.named && (tab.askedAt === null || (tab.unknown > 0 && tab.unknown <= r.unknownMax))) addDue(tab, now + r.batchWait, FIRST);
  else if (isReviewCount(tab.count) || idle) addDue(tab, Math.max(now + r.batchWait, (tab.askedAt ?? -Infinity) + r.minGap), REVIEW);
}

/** 「名前を付け直す」 on one tab: asked at once, even while resting. */
export function onPress(s: Schedule, id: string) {
  Object.assign(tabOf(s, id), { pressed: true, reasked: false });
}

/** The settings button: the same order and the same retries as naming after a start. */
export function onRedoAll(s: Schedule, now: number, ids: readonly string[]) {
  ids.forEach((id, order) => {
    const tab = tabOf(s, id);
    Object.assign(tab, { redo: true, reasked: false });
    addDue(tab, now, STARTUP, order);
  });
}

/** A closed tab. The stored name stays. */
export function remove(s: Schedule, id: string) {
  s.tabs.delete(id);
}

/** The conversation number became known: the plan moves from the tab number to it. */
export function rekey(s: Schedule, from: string, to: string) {
  const tab = s.tabs.get(from);
  if (!tab || from === to) return;
  const known = s.tabs.get(to);
  s.tabs.delete(from);
  if (!known) s.tabs.set(to, tab);
  const call = s.busy, asked = call?.asked.get(from);
  if (call && asked) {
    call.asked.delete(from);
    // An answer about a new tab must not replace the name the conversation already has.
    const moves = !known?.named && !call.asked.has(to);
    if (moves) call.asked.set(to, asked);
    else if (asked.manual) tab.pressed = true;
    call.ids = call.ids.flatMap(id => id !== from ? [id] : moves ? [to] : []);
  }
  if (!known) return;
  // The known conversation keeps its name, count and times. What happened on the
  // tab is added as if it had happened there, so the gaps still hold.
  if (tab.textAt !== null) for (let i = 0; i < tab.count; i++) onText(s, tab.textAt, to);
  if (tab.pressed) onPress(s, to);
  if (tab.redo) onRedoAll(s, tab.due?.at ?? tab.askedAt ?? 0, [to]);
}

/** The switch went off: what was waiting and what is on its way are both dropped. */
export function turnOff(s: Schedule) {
  for (const tab of s.tabs.values()) {
    Object.assign(tab, { due: null, pressed: false, manual: false, kept: null, redo: false, reasked: false });
    // What has no name was, in effect, never asked.
    if (!tab.named) tab.askedAt = null;
  }
  if (s.busy) s.busy.dropped = true;
}

/** The switch came back on: what has no name is named as after a start. */
export function turnOn(s: Schedule, now: number) {
  for (const tab of s.tabs.values()) if (!tab.named && tab.count > 0) addDue(tab, now, STARTUP);
}

/** Who to ask for now, or null. `on` is both switches. */
export function nextCall(s: Schedule, now: number, { on = true, freeGb = 8 } = {}): { ids: string[]; ranks: number[] } | null {
  const r = s.rules;
  if (s.busy) return null;
  const resting = now < s.pausedUntil || now < s.retryAt;       // only presses are asked while resting
  const rank = (tab: ScheduledName) => (tab.pressed ? PRESSED : tab.due!.rank);
  const at = (tab: ScheduledName) => (tab.pressed ? now : tab.due!.at);
  const all = [...s.tabs].filter(([, tab]) => tab.pressed || (tab.due && !resting));
  if (!all.some(([, tab]) => at(tab) <= now)) return null;
  if (!on || freeGb < r.minFreeGb) {
    s.blockedUntil = now + r.blockedWait;
    return null;
  }
  s.blockedUntil = -Infinity;
  const picked = all.filter(([, tab]) => at(tab) <= now || rank(tab) === FIRST)   // first messages still waiting join the call
    .sort(([, a], [, b]) => rank(a) - rank(b) || at(a) - at(b) || (a.due?.order ?? 0) - (b.due?.order ?? 0))
    .slice(0, r.perCall);
  const ids = picked.map(([id]) => id), ranks = picked.map(([, tab]) => rank(tab));
  const asked = new Map(picked.map(([id, tab]) => {
    if (tab.pressed) {
      if (!tab.manual) tab.kept = tab.due;
      tab.manual = true;
    }
    return [id, { key: id, due: tab.manual ? tab.kept : tab.due, count: tab.count, manual: tab.manual, redo: tab.redo }] as const;
  }));
  for (const [, tab] of picked) Object.assign(tab, { askedAt: now, due: null, pressed: false });
  s.busy = { ids, asked, dropped: false };
  return { ids, ranks };
}

/** The reply was read. A conversation missing from `results` counts as "bad". */
export function onAnswer(s: Schedule, now: number, results: ReadonlyMap<string, NameResult>, sent = true): PressOutcome[] {
  const call = s.busy;
  if (!call) return [];
  s.busy = null;
  if (sent) Object.assign(s, { fails: 0, pausedUntil: -Infinity, retryAt: -Infinity });
  if (call.dropped) return [];
  const outcomes: PressOutcome[] = [];
  for (const id of call.ids) {
    const tab = s.tabs.get(id);
    if (!tab) continue;
    const asked = call.asked.get(id)!, result = results.get(asked.key) ?? "bad";
    const good = result === "ok" || result === "same";
    if (good) Object.assign(tab, { named: true, unknown: 0 });
    // A press that arrived meanwhile is asked on its own.
    if (tab.pressed && !asked.manual) continue;
    if (result === "bad" && !tab.reasked) { tab.reasked = true; addDue(tab, now, REASK); continue; }   // asked again once, with the reason
    tab.reasked = false;
    // 「付け直す」 pressed while this call was on its way is still to be asked.
    if (asked.redo) tab.redo = false;
    if (asked.manual) {
      if (!sent && asked.due) addDue(tab, asked.due.at, asked.due.rank, asked.due.order);
      Object.assign(tab, { manual: false, kept: null });
      outcomes.push(good ? { id, ok: true } : { id, ok: false, reason: result === "unknown" ? "unknown" : "rules" });
    }
    if (result === "unknown" && !tab.named) {
      tab.unknown++;
      if (tab.count > asked.count && tab.unknown <= s.rules.unknownMax) addDue(tab, now, FIRST);   // the next message came meanwhile
    }
  }
  return outcomes;
}

/** The call was not made because another one is still running: everything goes back. */
export function onNotSent(s: Schedule, now: number, wait = s.rules.blockedWait) {
  const call = s.busy;
  if (!call) return;
  s.busy = null;
  if (call.dropped) return;
  s.blockedUntil = now + wait;
  for (const id of call.ids) {
    const tab = s.tabs.get(id);
    if (!tab) continue;
    const asked = call.asked.get(id)!;
    if (asked.manual) tab.pressed = true;
    if (asked.due) addDue(tab, asked.due.at, asked.due.rank, asked.due.order);
  }
}

/** A timeout, a CLI error or an unreadable reply. A press is reported and not repeated. */
export function onFail(s: Schedule, now: number): PressOutcome[] {
  const call = s.busy, r = s.rules;
  if (!call) return [];
  s.busy = null;
  if (call.dropped) return [];
  s.fails++;
  if (s.fails >= r.failMax) s.pausedUntil = now + r.pause; else s.retryAt = now + r.retryWait;
  const outcomes: PressOutcome[] = [];
  for (const id of call.ids) {
    const tab = s.tabs.get(id);
    if (!tab) continue;
    const asked = call.asked.get(id)!;
    if (asked.manual) {
      Object.assign(tab, { manual: false, kept: null, reasked: false });
      outcomes.push({ id, ok: false, reason: "failed" });
    }
    if (asked.due) {
      // A failed press cannot bring a waiting automatic review inside the ten-minute gap.
      const at = asked.due.rank === REVIEW ? Math.max(now, asked.due.at) : now;
      addDue(tab, at, asked.due.rank, asked.due.order);
    }
  }
  return outcomes;
}

/** When to call `nextCall` next. */
export function wakeAt(s: Schedule): number {
  if (s.busy) return Infinity;
  const rest = Math.max(s.pausedUntil, s.retryAt);
  const next = Math.min(Infinity, ...[...s.tabs.values()].filter(tab => tab.pressed || tab.due)
    .map(tab => (tab.pressed ? -Infinity : Math.max(tab.due!.at, rest))));
  return Math.max(next, s.blockedUntil);
}

/** Whether a new name may be put on screen now. Times are seconds since the last key and list mouse move. */
export const canShowName = ({ composing = false, sinceKey = Infinity, renaming = false, sinceListMouse = Infinity } = {}) =>
  !composing && !renaming && sinceKey >= 1 && sinceListMouse >= 5;
