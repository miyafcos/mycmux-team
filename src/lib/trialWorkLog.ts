import { trialSavedNotes, trialStateKind, type TrialItem } from "./agentWireConversation";

// Tool runs inside a reply follow the T3 work log (MessagesTimeline.logic.ts, 2053–2190).
// The reply itself remains visible. Its time opens the work, including failed and declined steps.

/** Timestamps are epoch milliseconds. pausedMs excludes the open wait, which starts at pausedAt. */
export interface ReplyTiming {
  start?: number;
  end?: number;
  pausedMs?: number;
  pausedAt?: number;
}

export type TrialLogRow =
  | { kind: "item"; item: TrialItem }
  | { kind: "tools"; id: string; items: readonly TrialItem[]; summary: string; target: string; failed: number; declined: number; live: TrialItem | null; open: boolean }
  | { kind: "turn"; id: string; turnId: string; rows: readonly TrialLogRow[]; count: number; label: string; failed: number; declined: number; open: boolean };

type TurnRow = Extract<TrialLogRow, { kind: "turn" }>;

export interface TrialFoldOptions {
  /** The active reply, even before its first message. */
  activeTurnId?: string | null;
  /** A turn is in progress: a run of tools with one running now shows the latest of them. */
  turning?: boolean;
  /** A pending approval or question pauses the active clock. */
  waiting?: boolean;
  turnEnds?: Readonly<Record<string, string>>;
  /** The last turn's end, for a caller that has no more than that. */
  lastTurn?: { turnId: string; status: string } | null;
  /** How long each turn this view saw start and finish took, in milliseconds. */
  durations?: ReadonlyMap<string, number>;
  /** The folds the reader opened. */
  open?: ReadonlySet<string>;
  /** The folds the reader closed: they stay closed even while the search hit is inside (the reader wins). */
  closed?: ReadonlySet<string>;
  /** The search hit: the folds that hold it open. */
  reveal?: string;
  /**
   * The rows of the folds the reader opened, by the id the fold had: a fold built again with other bounds
   * (an earlier page brought a row right before it) holds the rows of the one that was open, and is open
   * too (C3f1 stage review, round 2, F1A2-09).
   */
  inherit?: ReadonlyMap<string, readonly string[]>;
  /** What the turns worked out last time, so a turn whose rows and conditions did not change is not worked out again (F1A2-06). */
  cache?: TrialFoldCache;
}

/**
 * The memory of `foldTrialRows` between two calls; `computed` counts the turns worked out and `computedTools` the runs of
 * tools inside the work records (for the tests).
 */
export interface TrialFoldCache {
  turns: Map<string, TurnMemo>;
  computed: number;
  /** The runs of tools inside each record, by their id (C3f1 stage review, round 3, F1A3-11). */
  tools: Map<string, RunMemo>;
  computedTools: number;
}

export function createTrialFoldCache(): TrialFoldCache {
  return { turns: new Map(), computed: 0, tools: new Map(), computedTools: 0 };
}

// Rows that stand alone, as T3's todo list, context compaction and question answer do: they break a run
// of tools. The latest summary of the conversation and an answer also stay out of a turn's fold.
const plan = "計画";
const compaction = "会話の要約";
const answers = new Set(["あなたが応答しました", "応答済み"]);
const labelLimit = 160;

// The project's TypeScript lib has no Array.prototype.findLast.
function findLast<T>(values: readonly T[], test: (value: T) => boolean): T | undefined {
  for (let index = values.length - 1; index >= 0; index--) if (test(values[index]!)) return values[index];
  return undefined;
}

function firstLine(text: string): string {
  return text.trim().split(/\r?\n/, 1)[0]!.trim();
}

function clip(text: string): string {
  return text.length > labelLimit ? text.slice(0, labelLimit - 1) + "…" : text;
}

function kindOf(item: TrialItem): string {
  if (item.tool?.kind === "command") return "コマンド";
  if (item.tool?.kind === "file") return "ファイルの変更";
  return item.title || "処理";
}

function targetOf(item: TrialItem): string {
  const tool = item.tool;
  if (tool?.kind === "command") return firstLine(tool.command ?? "");
  if (tool?.kind === "file") return firstLine(tool.paths[0] ?? "");
  const kind = kindOf(item);
  return kind === "処理" || kind === "ツール" ? firstLine(item.details[0] ?? "") : "";
}

/** One line for a tool (T3's singleToolCallLabel): the kind and what it acted on. */
export function trialToolLabel(item: TrialItem): string {
  const kind = kindOf(item);
  const target = targetOf(item);
  const more = item.tool?.kind === "file" ? item.tool.paths.length - 1 : 0;
  return clip(target ? `${kind} ${target}${more > 0 ? ` ほか ${more} 件` : ""}` : kind);
}

export function trialToolDeclined(item: TrialItem): boolean {
  return item.tool?.status === "declined";
}

/** A refusal is a separate outcome even if the provider includes a nonzero exit code. */
export function trialToolFailed(item: TrialItem): boolean {
  const tool = item.tool;
  if (!tool || trialToolDeclined(item)) return false;
  return (tool.exitCode !== null && tool.exitCode !== "0") || tool.status === "failed";
}

function toolCounts(items: readonly TrialItem[]) {
  let failed = 0;
  let declined = 0;
  for (const item of items) {
    if (trialToolDeclined(item)) declined++;
    else if (trialToolFailed(item)) failed++;
  }
  return { failed, declined };
}

/** Whole seconds until an hour, then whole minutes. The clock itself uses epoch milliseconds. */
export function formatTrialDuration(ms: number): string {
  const seconds = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1_000) : 0;
  if (seconds < 60) return seconds + "秒";
  const minutes = Math.floor(seconds / 60);
  const two = (value: number) => String(value).padStart(2, "0");
  return minutes < 60
    ? minutes + "分" + two(seconds % 60) + "秒"
    : Math.floor(minutes / 60) + "時間" + two(minutes % 60) + "分";
}

/** The turn of a row: the saved history keeps it; a live row's id is the [turn, item] pair. */
export function trialItemTurn(item: TrialItem & { turnId?: string }): string | undefined {
  if (item.turnId) return item.turnId;
  if (!item.id.startsWith("[")) return undefined;
  try {
    const [turn] = JSON.parse(item.id) as [unknown];
    return typeof turn === "string" ? turn : undefined;
  } catch {
    return undefined;
  }
}

function summarize(items: readonly TrialItem[]): Pick<ToolsRow, "summary" | "target"> {
  const counts = new Map<string, number>();
  let target = "";
  for (const item of items) {
    const kind = kindOf(item);
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
    target ||= targetOf(item);
  }
  const kinds = [...counts].map(([kind, count], index) => ({ kind, count, index }));
  const shown = [...kinds].sort((a, b) => b.count - a.count || a.index - b.index).slice(0, 2).sort((a, b) => a.index - b.index);
  const rest = items.length - shown.reduce((sum, { count }) => sum + count, 0);
  const summary = [...shown.map(({ kind, count }) => `${kind} ${count} 件`), ...(rest > 0 ? [`ほか ${rest} 件`] : [])].join("・");
  return { summary, target };
}

const archived = (item: TrialItem) => !item.id.startsWith("[");

/** A row whose words already say what happened (an answer, a note of the saved transcript): "完了" is not added to it. */
export function trialRowSaysItself(item: TrialItem): boolean {
  return answers.has(item.title) || trialSavedNotes.has(item.title);
}

/** A row that is a tool or another step of the work: not a message, a plan, a summary or an answer. */
function stepLike(item: TrialItem): boolean {
  return item.role === "detail" && item.title !== plan && item.title !== compaction && !trialRowSaysItself(item);
}

/**
 * Whether the tool's own state says it is running: it has not finished or failed, and the state it carries is
 * "in progress" (or none: a row whose kind keeps no state). A state that is not known to mean running (a
 * helper agent whose state came as a word nobody knows) is not running (C3f1 stage review, round 2, F1A2-14).
 */
function stateSaysRunning(item: TrialItem): boolean {
  if (item.complete || trialToolFailed(item) || trialToolDeclined(item)) return false;
  const status = item.tool?.status;
  if (status === null || status === undefined) return true;
  return trialStateKind(status) === "running";
}

/**
 * Whether a tool is running now, the one test for the shine and for the folds (C3f1 stage review, round 2,
 * F1A2-11): a turn is in progress, the tool is in it (a saved row never is), and its own state says running. A
 * failure, a tool left unfinished by an earlier turn and one whose state is not known are not.
 */
export function trialToolRunning(
  item: TrialItem, options: { turning?: boolean; activeTurnId?: string | null },
): boolean {
  return options.turning === true && item.role === "detail" && !!options.activeTurnId && !archived(item)
    && trialItemTurn(item) === options.activeTurnId && stateSaysRunning(item);
}

/**
 * Whether the conversation is answering: the one value the shine, the folds and the flow mark of the view are given
 * (C3f1 stage review, round 3, F1A3-13). The view owns the conversation, its activity says a turn runs, and no
 * question or approval waits for the reader: while one waits the turn is stopped on it, and what is unfinished is
 * not working.
 */
export function trialAnswering(ownsLive: boolean, activity: string | undefined, pending: number): boolean {
  return ownsLive && activity === "turning" && pending === 0;
}

/** Keep unfinished, failed and declined work visible as individual rows inside an open record. */
function needsEyes(item: TrialItem, options: TrialFoldOptions): boolean {
  return stepLike(item) && (trialToolFailed(item) || trialToolDeclined(item) || (!item.complete && !trialToolRunning(item, options)));
}

/** A tool of a known turn that is not a row to show alone may join a run of tools. */
function groupable(item: TrialItem, options: TrialFoldOptions): boolean {
  return stepLike(item) && trialItemTurn(item) !== undefined && !needsEyes(item, options);
}

/** The kind of a fold by its id: a reply record or a run of tools. What the reader did with one is handed to its own kind only. */
export function trialFoldKind(id: string): "turn" | "tools" {
  return id.startsWith("turn:") ? "turn" : "tools";
}

/**
 * Whether a fold is open: the reader's hand wins, then what the reader closed or opened on a fold of the same kind that
 * held these rows (a fold built again with other bounds), then the search hit. A fold of the other kind that shares
 * rows with it does not hand anything on (C3f1 stage review, round 3, F1A3-14).
 */
function opened(id: string, options: TrialFoldOptions, rowIds: readonly string[]): boolean {
  if (options.closed?.has(id)) return false;
  if (options.open?.has(id)) return true;
  const kind = trialFoldKind(id);
  const handed = (hand: ReadonlySet<string> | undefined): boolean => {
    if (!hand || !options.inherit) return false;
    for (const [before, ids] of options.inherit) {
      if (hand.has(before) && trialFoldKind(before) === kind && ids.some(rowId => rowIds.includes(rowId))) return true;
    }
    return false;
  };
  if (handed(options.closed)) return false;
  if (options.reveal !== undefined && rowIds.includes(options.reveal)) return true;
  return handed(options.open);
}

type ToolsRow = Extract<TrialLogRow, { kind: "tools" }>;

/** A run of tools inside the work records as it was built, and what it depends on besides its rows (F1A3-11). */
interface RunMemo {
  items: readonly TrialItem[];
  turning: boolean;
  active: string | null;
  open: boolean;
  row: ToolsRow;
}

function groupTools(
  items: readonly TrialItem[], breaks: readonly boolean[], options: TrialFoldOptions,
  memory?: { cache: TrialFoldCache; next: Map<string, RunMemo> },
): TrialLogRow[] {
  const result: TrialLogRow[] = [];
  let run: TrialItem[] = [];
  const flush = () => {
    if (run.length === 1) result.push({ kind: "item", item: run[0]! });
    else if (run.length > 1) {
      const members = run;
      const id = "tools:" + members[0]!.id;
      const open = opened(id, options, members.map(item => item.id));
      const turning = options.turning === true;
      const active = options.activeTurnId ?? null;
      const old = memory?.cache.tools.get(id);
      let row: ToolsRow;
      if (old && old.turning === turning && old.active === active && old.open === open && old.items.length === members.length
        && old.items.every((item, index) => item === members[index])) row = old.row;
      else {
        if (memory) memory.cache.computedTools += 1;
        row = { kind: "tools", id, items: members, ...summarize(members), ...toolCounts(members),
          live: findLast(members, item => trialToolRunning(item, options)) ?? null, open };
      }
      memory?.next.set(id, { items: members, turning, active, open, row });
      result.push(row);
    }
    run = [];
  };
  items.forEach((item, index) => {
    if (breaks[index]) flush();
    if (groupable(item, options)) run.push(item);
    else {
      flush();
      result.push({ kind: "item", item });
    }
  });
  flush();
  return result;
}

function turnEnd(turn: string, options: TrialFoldOptions): string | undefined {
  const ends = options.turnEnds;
  if (ends && Object.prototype.hasOwnProperty.call(ends, turn)) return ends[turn];
  return options.lastTurn?.turnId === turn ? options.lastTurn.status : undefined;
}

/** A fold built for a turn, as it was open when it was built. */
export interface FoldMark {
  id: string;
  rowIds: readonly string[];
  open: boolean;
}

interface Work {
  items: TrialItem[];
  breaks: boolean[];
  last: number;
}

interface TurnMemo {
  items: readonly TrialItem[];
  breaks: readonly boolean[];
  end: string | undefined;
  active: boolean;
  label: string;
  folds: readonly FoldMark[];
  row: TurnRow;
}

function marksOf(rows: readonly TrialLogRow[]): FoldMark[] {
  return rows.flatMap((row): FoldMark[] => {
    if (row.kind === "item") return [];
    if (row.kind === "tools") return [{ id: row.id, rowIds: row.items.map(item => item.id), open: row.open }];
    return [{ id: row.id, rowIds: trialFoldRowIds(row), open: row.open }, ...marksOf(row.rows)];
  });
}

/** The ids of the rows a fold holds, at any depth. */
export function trialFoldRowIds(row: TrialLogRow): string[] {
  if (row.kind === "item") return [row.item.id];
  if (row.kind === "tools") return row.items.map(item => item.id);
  return row.rows.flatMap(trialFoldRowIds);
}

/** Only a work item moves into the record. Earlier messages, follow-ups, plans and status text keep their place. */
export function foldTrialRows(rows: readonly TrialItem[], options: TrialFoldOptions): TrialLogRow[] {
  const turns = new Map<string, Work>();
  const active = options.activeTurnId;
  const cache = options.cache;
  const memory = cache ? { cache, next: new Map<string, RunMemo>() } : undefined;
  const result: TrialLogRow[] = [];

  // Preserve the breaks between adjacent tools when we move the record below the reply.
  // A saved row with no known turn must never acquire the time or identity of an adjacent turn.
  rows.forEach((item, index) => {
    const turn = trialItemTurn(item);
    if (!turn) return;
    const work: Work = turns.get(turn) ?? { items: [], breaks: [], last: -1 };
    if (stepLike(item)) {
      work.breaks.push(!work.items.length || work.items[work.items.length - 1] !== rows[index - 1]);
      work.items.push(item);
    }
    work.last = index;
    turns.set(turn, work);
  });

  function append(turn: string, work: Work) {
    const current = turn === active;
    const label = current && options.waiting ? "返答待ち" : current && options.turning ? "考え中"
      : !current && options.durations?.has(turn) ? "かかった時間" : "作業の記録";
    if (!work.items.length && label === "作業の記録") {
      cache?.turns.delete(turn);
      return;
    }
    const { items, breaks } = work;
    const end = turnEnd(turn, options);
    const memo = cache?.turns.get(turn);
    if (memo && memo.active === current && memo.end === end && memo.label === label
      && memo.items.length === items.length && items.every((it, i) => memo.items[i] === it && memo.breaks[i] === breaks[i])
      && memo.folds.every(fold => opened(fold.id, options, fold.rowIds) === fold.open)) {
      result.push(memo.row);
      if (memory) for (const row of memo.row.rows) {
        if (row.kind !== "tools") continue;
        const run = memory.cache.tools.get(row.id);
        if (run) memory.next.set(row.id, run);
      }
      return;
    }
    const id = "turn:" + turn.replaceAll("%", "%25").replaceAll(":", "%3A");
    const row: TurnRow = {
      kind: "turn", id, turnId: turn, label, count: items.length, ...toolCounts(items),
      open: opened(id, options, items.map(item => item.id)), rows: groupTools(items, breaks, options, memory),
    };
    result.push(row);
    if (cache) {
      cache.computed += 1;
      cache.turns.set(turn, { items, breaks, active: current, end, label, folds: marksOf([row]), row });
    }
  }

  rows.forEach((item, index) => {
    const turn = trialItemTurn(item);
    if (!stepLike(item)) result.push({ kind: "item", item });
    else if (!turn) {
      const id = "turn:orphan:" + item.id;
      result.push({ kind: "turn", id, turnId: "", count: 1, label: "作業の記録", ...toolCounts([item]),
        open: opened(id, options, [item.id]), rows: [{ kind: "item", item }] });
    }
    if (turn && turn !== active) {
      const work = turns.get(turn)!;
      if (work.last === index) append(turn, work);
    }
  });
  // The first words may not have arrived yet. A running clock still belongs at the foot of the column.
  if (active) append(active, turns.get(active) ?? { items: [], breaks: [], last: -1 });
  if (cache && memory) {
    cache.tools = memory.next;
    for (const turn of cache.turns.keys()) if (!turns.has(turn) && turn !== active) cache.turns.delete(turn);
  }
  return result;
}

function keyOf(row: TrialLogRow): string {
  return row.kind === "item" ? row.item.id : row.id;
}

function share(old: TrialLogRow | undefined, row: TrialLogRow): TrialLogRow {
  if (!old || old.kind !== row.kind) return row;
  if (row.kind === "item") return (old as typeof row).item === row.item ? old : row;
  if (row.kind === "tools") {
    const before = old as typeof row;
    return before.id === row.id && before.summary === row.summary && before.target === row.target
      && before.failed === row.failed && before.declined === row.declined && before.open === row.open
      && before.live === row.live && before.items.length === row.items.length
      && before.items.every((item, index) => item === row.items[index]) ? old : row;
  }
  const before = old as typeof row;
  const rows = shareTrialRows(before.rows, row.rows);
  return before.id === row.id && before.turnId === row.turnId && before.count === row.count && before.label === row.label
    && before.failed === row.failed && before.declined === row.declined
    && before.open === row.open && rows.length === before.rows.length && rows.every((child, index) => child === before.rows[index])
    ? old : { ...row, rows };
}

/**
 * The rows of a new fold, with the rows that did not change replaced by the objects of the last one, so the
 * lines that draw them are not run again when a letter is added to the message that runs (F1A-08).
 */
export function shareTrialRows(previous: readonly TrialLogRow[], next: readonly TrialLogRow[]): TrialLogRow[] {
  const before = new Map(previous.map(row => [keyOf(row), row]));
  return next.map(row => share(before.get(keyOf(row)), row));
}

/** Every fold of a result at any depth: its id, the ids of the rows it holds and whether it is open. */
export function trialFolds(rows: readonly TrialLogRow[]): FoldMark[] {
  return marksOf(rows);
}

/**
 * The rows of the folds of a result that the reader opened or closed (`hand`: their ids), by id, for the next call's
 * `inherit`: a fold that is not in the result any more keeps the rows it was last seen with. Folds of every kind and
 * depth are kept (F1A2-09, F1A3-14).
 */
export function rememberOpenFolds(
  result: readonly TrialLogRow[], hand: ReadonlySet<string>, previous: ReadonlyMap<string, readonly string[]>,
): ReadonlyMap<string, readonly string[]> {
  if (!hand.size) return previous.size ? new Map() : previous;
  const folds = new Map(marksOf(result).map(mark => [mark.id, mark.rowIds]));
  const next = new Map<string, readonly string[]>();
  for (const id of hand) {
    const ids = folds.get(id) ?? previous.get(id);
    if (ids) next.set(id, ids);
  }
  return next;
}

/** The folds that hold a row, outermost first, as one string: it changes when the row moves (F1A-15). */
export function trialRowPlace(rows: readonly TrialLogRow[], id: string | undefined): string {
  if (!id) return "";
  const walk = (list: readonly TrialLogRow[], path: string[]): string[] | undefined => {
    for (const row of list) {
      if (row.kind === "item") {
        if (row.item.id === id) return path;
      } else if (row.kind === "tools") {
        if (row.items.some(item => item.id === id)) return [...path, row.id];
      } else {
        const found = walk(row.rows, [...path, row.id]);
        if (found) return found;
      }
    }
    return undefined;
  };
  return (walk(rows, []) ?? []).join("/");
}
