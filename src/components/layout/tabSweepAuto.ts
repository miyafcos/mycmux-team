import { invoke } from "@tauri-apps/api/core";
import {
  TOAST_UNDO_DISMISS_MS,
  useToastStore,
  type ToastAction,
  type ToastCategory,
  type ToastKind,
} from "../../stores/toastStore";
import { aiFeatureSet } from "../../lib/aiFeature";
import { useAiSettingsStore } from "../../stores/aiSettingsStore";
import { useSettingsStore } from "../../stores/settingsStore";
import {
  applySweep,
  buildJudgePrompt,
  buildSweepRows,
  formatJudgeError,
  formatSweepFailures,
  mayTickInAdvance,
  parseJudgeOutputResult,
  scanTabs,
  TAB_SWEEP_OPEN_EVENT,
  type SweepApplyResult,
  type SweepPlan,
  type SweepReport,
  type SweepRow,
  type Verdict,
} from "./tabSweep";
import { restoreClosedBatch } from "../../lib/closedTabRestore";
import { pendingBatchCloses } from "../../stores/closedPaneStore";

type AutoSweepSettings = {
  aiEnabled: boolean;
  aiProvider: Parameters<typeof formatJudgeError>[1];
  autoSweepCloseWithoutConfirmation?: boolean;
};

export interface AutoSweepReview {
  report: SweepReport;
  plan: SweepPlan;
  verdicts: Verdict[];
  fallbackReason?: string;
  /** Every row the person may tick; without it, only what the plan ticks. */
  offeredIds?: string[];
  /** The judge's answer, when the list opened before it arrived. */
  later?: Promise<LateJudgement>;
}

export interface LateJudgement {
  verdicts: Verdict[];
  tickIds: string[];
  offeredIds: string[];
  failure?: string;
}

export type ConfirmAutoSweep = (review: AutoSweepReview) => Promise<readonly string[] | null>;

export function sweepReviewTargetIds(plan: SweepPlan): string[] {
  return [...(plan.closeDeadTabIds ?? []), ...(plan.manualCloseCandidateTabIds ?? []), ...(plan.closeCandidateTabIds ?? [])];
}

const idsOf = (rows: readonly SweepRow[]) => rows.map((row) => row.tab.id);
/** Closing these loses the conversation, so the person is shown them and may tick them. */
const lostRows = (rows: readonly SweepRow[]) => rows.filter((row) => row.selectable && row.tab.noConversation);
const offerIds = (rows: readonly SweepRow[], others: readonly SweepRow[]) => [...new Set(idsOf([...others, ...lostRows(rows)]))];
const tickable = (rows: readonly SweepRow[]) => rows.filter((row) => mayTickInAdvance(row.tab));
/** Listed without the judge: finished children and ended programs. */
const decidedRows = (rows: readonly SweepRow[]) => rows.filter((row) => row.group === "CHILD" || row.group === "DEAD");
const judgedRows = (rows: readonly SweepRow[], verdicts: readonly Verdict[]) => rows.filter((row) => row.group === "CANDIDATE"
  && verdicts.some((verdict) => verdict.id === row.tab.id && verdict.verdict === "done_waiting"));

/** Sends each approved row down the channel its kind closes through. */
function planFor(ids: readonly string[], rows: readonly SweepRow[], verdicts: Verdict[] | null): SweepPlan {
  const approved = new Set(ids);
  const of = (wanted: readonly SweepRow[]) => idsOf(wanted).filter((id) => approved.has(id));
  // Finished children and tabs without a conversation id need no verdict: the person ticked them.
  const manual = of(rows.filter((row) => row.kind === "CANDIDATE" && (row.group === "CHILD" || row.tab.noConversation)));
  return {
    closeDeadTabIds: of(rows.filter((row) => row.kind === "DEAD")),
    ...(manual.length > 0 ? { manualCloseCandidateTabIds: manual } : {}),
    ...(verdicts ? { closeCandidateTabIds: of(judgedRows(rows, verdicts)).filter((id) => !manual.includes(id)), verdicts } : {}),
    listed: rows.filter((row) => approved.has(row.tab.id)).map((row) => row.tab),
  };
}

export interface AutoSweepDependencies {
  settings: () => AutoSweepSettings;
  scanTabs: () => Promise<SweepReport>;
  invokeJudge: (prompt: string, requestId: string) => Promise<string>;
  applySweep: (plan: SweepPlan) => Promise<SweepApplyResult>;
  pushToast: (
    message: string,
    kind: ToastKind,
    actions?: ToastAction[],
    durationMs?: number,
    category?: ToastCategory,
  ) => string | void;
  restoreClosedTabs: (batch: string) => void;
  /** Stops a judgment whose list was answered before it arrived. */
  abortJudge?: (requestId: string) => void;
  openDetails: () => void;
  requestId: () => string;
  confirmSweep: ConfirmAutoSweep;
}

export interface AutoSweepRunResult {
  renamed: number;
  closed: number;
  fallback: boolean;
  cancelled?: boolean;
}

function defaultRequestId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

const defaultDependencies: AutoSweepDependencies = {
  settings: () => ({
    ...useAiSettingsStore.getState(),
    aiProvider: aiFeatureSet("tab_sweep")?.provider ?? useAiSettingsStore.getState().aiProvider,
    autoSweepCloseWithoutConfirmation: useSettingsStore.getState().autoSweepCloseWithoutConfirmation,
  }),
  scanTabs,
  invokeJudge: (prompt, requestId) => invoke<string>("run_tab_sweep_judge", { prompt, requestId }),
  applySweep,
  pushToast: (message, kind, actions, durationMs, category) =>
    useToastStore.getState().pushToast(message, kind, undefined, actions, durationMs, category),
  restoreClosedTabs: (batch) => void restoreClosedBatch(batch),
  abortJudge: (requestId) => void invoke("abort_tab_sweep_judge", { requestId }).catch(() => undefined),
  openDetails: () => window.dispatchEvent(new Event(TAB_SWEEP_OPEN_EVENT)),
  requestId: defaultRequestId,
  // A missing review host must never silently authorize closing panes.
  confirmSweep: async () => null,
};

// トーストは 8 秒で消えて履歴が残らないので、機能名を頭に置いて 1 行で
// 「誰が何をしたか」が読めるようにする (2026-09-09 作者の指摘)。
const SWEEP_LABEL = "タブの自動掃除";

function completionMessage(result: SweepApplyResult): string {
  const base = result.closed > 0 || result.waiting?.length
    ? `${SWEEP_LABEL}: ${result.closed}件のタブを閉じました`
    : `${SWEEP_LABEL}: ${result.failed?.length ? "閉じたタブはありません" : "閉じる対象のタブはありませんでした"}`;
  return `${base}${formatSweepFailures(result)}`;
}

/** The result of a sweep the person pressed: told with the default settings, failures always. */
const resultCategory = (result: SweepApplyResult): ToastCategory => (result.failed?.length && !result.settled ? "failure" : "user-action");

/** 取り消し for one sweep; a close still running past its time limit counts too. */
function undoAction(result: SweepApplyResult, restore: (batch: string) => void): ToastAction | null {
  const { batch, closed } = result;
  if (!batch || (closed === 0 && !pendingBatchCloses(batch))) return null;
  return { label: "取り消し", run: () => restore(batch) };
}

function afterWaiting(result: SweepApplyResult, notice: string | void, tell: (final: SweepApplyResult) => void): void {
  void result.settled?.then((final) => {
    if (notice) useToastStore.getState().dismissToast(notice);
    tell(final);
  });
}

/** The notice for a close made on the sweep screen itself. */
export function offerSweepUndo(result: SweepApplyResult): void {
  const undo = undoAction(result, defaultDependencies.restoreClosedTabs);
  if (!undo && !result.failed?.length && !result.waiting?.length) return;
  const actions = undo ? [undo] : [];
  if (result.failed?.length) actions.push({ label: "内訳", run: defaultDependencies.openDetails });
  const notice = useToastStore.getState().pushToast(
    `タブ掃除: ${result.closed}件のタブを閉じました${formatSweepFailures(result)}`, "info", undefined,
    actions, undo ? TOAST_UNDO_DISMISS_MS : undefined, resultCategory(result));
  afterWaiting(result, notice, offerSweepUndo);
}

export function createAutoSweepRunner(dependencies: AutoSweepDependencies = defaultDependencies) {
  let running: Promise<AutoSweepRunResult> | null = null;

  const showDetails = (): ToastAction => ({ label: "内訳", run: dependencies.openDetails });
  const applyReviewed = async (
    review: AutoSweepReview,
    confirm: ConfirmAutoSweep,
    lateVerdicts: () => Verdict[] | null = () => null,
  ): Promise<SweepApplyResult | null> => {
    const rows = buildSweepRows(review.report);
    const ticked = sweepReviewTargetIds(review.plan);
    const offered = review.offeredIds ?? ticked;
    // Closing at once never covers a finished child, or a tab whose conversation would be lost.
    const mustShow = rows.some((row) => row.group === "CHILD" || row.tab.noConversation === true);
    let approved: readonly string[] | null = ticked;
    if (mustShow || (offered.length > 0 && !dependencies.settings().autoSweepCloseWithoutConfirmation)) {
      try {
        approved = await confirm(review);
      } catch {
        approved = null;
      }
      if (!approved || approved.length === 0) {
        dependencies.pushToast(`${SWEEP_LABEL}: 確認を取り消しました。タブは閉じていません`, "info", undefined, undefined, "user-action");
        return null;
      }
    }
    if (approved.length === 0) return { renamed: 0, closed: 0, skipped: [], errors: [] };
    const verdicts = lateVerdicts() ?? (review.plan.closeCandidateTabIds ? review.verdicts : null);
    return dependencies.applySweep(planFor(approved, rows, verdicts));
  };
  const fallback = async (
    reason: unknown, provider: AutoSweepSettings["aiProvider"], confirm: ConfirmAutoSweep, report: SweepReport,
  ): Promise<AutoSweepRunResult> => {
    const rows = buildSweepRows(report);
    const decided = decidedRows(rows);
    const prefix = formatJudgeError(reason, provider).summary;
    const result = await applyReviewed({ report, verdicts: [], fallbackReason: prefix, offeredIds: offerIds(rows, decided),
      plan: planFor(idsOf(tickable(decided)), rows, null) }, confirm);
    if (!result) return { renamed: 0, closed: 0, fallback: true, cancelled: true };
    const undo = undoAction(result, dependencies.restoreClosedTabs);
    const scope = rows.some((row) => row.group === "CHILD") ? "終わった子と終了済みの" : "終了済みの";
    const notice = dependencies.pushToast(
      (result.closed > 0
        ? `${SWEEP_LABEL}: AI判定を使えなかったため、${scope}${result.closed}件だけ閉じました。${prefix}`
        : `${SWEEP_LABEL}: AI判定を使えなかったため、${scope}タブだけを対象にしました。${prefix}`)
        + formatSweepFailures(result),
      "info",
      undo ? [undo, showDetails()] : [showDetails()],
      undo ? TOAST_UNDO_DISMISS_MS : undefined,
      "failure",
    );
    afterWaiting(result, notice, (late) => {
      const lateUndo = undoAction(late, dependencies.restoreClosedTabs);
      dependencies.pushToast(completionMessage(late), "info", lateUndo ? [lateUndo, showDetails()] : [showDetails()],
        lateUndo ? TOAST_UNDO_DISMISS_MS : undefined, resultCategory(late));
    });
    return { renamed: 0, closed: result.closed, fallback: true };
  };

  const execute = async (confirm: ConfirmAutoSweep): Promise<AutoSweepRunResult> => {
    const settings = dependencies.settings();
    try {
      const report = await dependencies.scanTabs();
      const rows = buildSweepRows(report);
      const candidates = rows.filter((row) => row.group === "CANDIDATE").map((row) => row.tab);
      if (!settings.aiEnabled && candidates.length > 0) {
        return fallback({ code: "ai_disabled" }, settings.aiProvider, confirm, report);
      }
      const requestId = dependencies.requestId();
      const judge = async (): Promise<Verdict[]> => {
        const judgeRaw = candidates.length > 0
          ? await dependencies.invokeJudge(buildJudgePrompt(candidates, []), requestId)
          : "[]";
        const judged = parseJudgeOutputResult(judgeRaw, candidates.map((tab) => tab.id));
        if (!judged.valid) throw { code: "parse_failed", detail: "judge output was not a complete valid JSON array" };
        return judged.verdicts;
      };
      const decided = decidedRows(rows);
      let closeResult: SweepApplyResult | null;

      if (candidates.length > 0 && rows.some((row) => row.group === "CHILD")) {
        // The finished children are listed at once; the judge's ticks join when they arrive.
        let verdicts: Verdict[] = [];
        let answered = false;
        const later = judge().then((judged): LateJudgement => {
          verdicts = judged;
          const found = judgedRows(rows, judged);
          return { verdicts: judged, tickIds: idsOf(tickable(found)), offeredIds: idsOf(found) };
        }, (error): LateJudgement => (
          { verdicts: [], tickIds: [], offeredIds: [], failure: formatJudgeError(error, settings.aiProvider).summary }
        )).finally(() => { answered = true; });
        closeResult = await applyReviewed({ report, verdicts: [], offeredIds: offerIds(rows, decided), later,
          plan: planFor(idsOf(tickable(decided)), rows, null) }, confirm, () => verdicts);
        if (!answered) dependencies.abortJudge?.(requestId);
      } else {
        const verdicts = await judge();
        const offered = [...decided, ...judgedRows(rows, verdicts)];
        closeResult = await applyReviewed({ report, verdicts, offeredIds: offerIds(rows, offered),
          plan: planFor(idsOf(tickable(offered)), rows, verdicts) }, confirm);
      }

      if (!closeResult) return { renamed: 0, closed: 0, fallback: false, cancelled: true };
      const closed = closeResult.closed;
      const tell = (result: SweepApplyResult) => {
        const undo = undoAction(result, dependencies.restoreClosedTabs);
        return dependencies.pushToast(
          completionMessage(result),
          "info",
          undo ? [undo, showDetails()] : [showDetails()],
          undo ? TOAST_UNDO_DISMISS_MS : undefined,
          resultCategory(result),
        );
      };
      afterWaiting(closeResult, tell(closeResult), tell);
      return { renamed: 0, closed, fallback: false };
    } catch (error) {
      try {
        return await fallback(error, settings.aiProvider, confirm, await dependencies.scanTabs());
      } catch (fallbackError) {
        dependencies.pushToast(
          `${SWEEP_LABEL}に失敗しました: ${formatJudgeError(fallbackError, settings.aiProvider).summary}`,
          "error",
          [showDetails()],
          undefined,
          "failure",
        );
        throw fallbackError;
      }
    }
  };

  return {
    get running() { return running !== null; },
    run: (confirm: ConfirmAutoSweep = dependencies.confirmSweep): Promise<AutoSweepRunResult | undefined> => {
      if (running) return Promise.resolve(undefined);
      running = execute(confirm).finally(() => { running = null; });
      return running;
    },
  };
}

const defaultRunner = createAutoSweepRunner();

export function runAutoSweep(confirm?: ConfirmAutoSweep): Promise<AutoSweepRunResult | undefined> {
  return defaultRunner.run(confirm);
}
