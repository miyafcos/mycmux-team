import { getTabDisplayLabel } from "../../lib/tabDisplayLabel";
import { invoke } from "@tauri-apps/api/core";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { OverlayShell } from "../common/OverlayShell";
import { PaneLeftoverProcesses } from "./PaneLeftoverProcesses";
import {
  applySweep,
  applyVerdictSelection,
  buildJudgePrompt,
  buildSweepRows,
  formatJudgeError,
  formatLastOutputAge,
  formatSweepAiNote,
  formatSweepCompletion,
  initialSweepSelection,
  lastMeaningfulTailLine,
  matchesNameIdea,
  parseJudgeOutputResult,
  retainSweepSelection,
  scanTabs,
  shortenCwdFromStart,
  splitSweepSelection,
  sweepHoldNotes,
  sweepJudgeTargets,
  toggleSweepSelection,
  sweepReopenNote,
  type SweepGroup,
  type SweepLockReason,
  type SweepReport,
  type SweepRow,
  type SweepTab,
  type Verdict,
} from "./tabSweep";
import { aiFeatureSetFrom, refreshCodexModels } from "../../lib/aiFeature";
import { suggestTabNames, type NameIdeaTarget } from "../../lib/autoNameAiRunner";
import { useAiSettingsStore } from "../../stores/aiSettingsStore";
import { aiSettingsStrings, featuresStrings } from "../settings/settingsStrings";
import { formatShortcutLabel } from "../../lib/keybindings";
import { useKeybindingStore } from "../../stores/keybindingStore";
import { offerSweepUndo, sweepReviewTargetIds, type AutoSweepReview } from "./tabSweepAuto";
import { AgentDormancyCandidates } from "./AgentDormancyCandidates";
import { shownName } from "../../lib/autoNameOwnership";

interface TabSweepPanelProps {
  open: boolean;
  visible: boolean;
  closing?: boolean;
  onClose: () => void;
  autoReview?: AutoSweepReview | null;
  onConfirmSweep?: (ids: readonly string[]) => void;
}

const lockReasonLabels: Record<SweepLockReason, string> = {
  queued_input: "未送信の指示あり",
  recent_output: "5分以内に出力",
  active: "表示中",
  working: "作業中",
  background_work: "実行中の処理があります",
  attention: "回答・確認が必要、または作業中",
  buffer_unavailable: "画面を確認できない",
  not_at_prompt: "入力待ちを確認できない",
  unsupported_tab: "対象外のタブ",
  unread: "読んでいない返事あり",
  work_unknown: "実行中の処理を確認できません",
};

function lockReasonText(tab: SweepTab, reason: SweepLockReason): string {
  return reason === "background_work" && tab.runningLine
    ? `${lockReasonLabels[reason]}（${tab.runningLine}）`
    : lockReasonLabels[reason];
}

const verdictLabels: Record<Exclude<Verdict["verdict"], "unknown">, string> = {
  done_waiting: "作業完了",
  queued_input: "未送信あり",
  working: "作業中",
};

const groupLabels: Record<SweepGroup, string> = {
  CHILD: "終わった子",
  DEAD: "プログラム終了済み",
  CANDIDATE: "入力待ちの候補",
  LOCKED: "閉じられないタブ",
};

const actionButtonStyle: CSSProperties = {
  border: "1px solid var(--cmux-border)",
  borderRadius: 5,
  background: "var(--cmux-hover)",
  color: "var(--cmux-text)",
  padding: "5px 9px",
  fontSize: "var(--cmux-text-11)",
  cursor: "pointer",
  whiteSpace: "nowrap",
};

const noteStyle: CSSProperties = { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" };

const chipStyle: CSSProperties = {
  padding: "2px 6px",
  borderRadius: 999,
  background: "var(--cmux-hover)",
  color: "var(--cmux-text-secondary)",
  fontSize: "var(--cmux-font-size-xs)",
};

function ActionButton({
  children,
  danger = false,
  disabled = false,
  onClick,
  ariaLabel,
  buttonRef,
  primary = false,
  title,
}: {
  children: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
  ariaLabel?: string;
  buttonRef?: Ref<HTMLButtonElement>;
  primary?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      ref={buttonRef}
      data-tab-sweep-primary={primary ? "true" : undefined}
      onClick={onClick}
      aria-label={ariaLabel}
      title={title}
      style={{
        ...actionButtonStyle,
        ...(danger ? { color: "var(--cmux-red)", borderColor: "color-mix(in srgb, var(--cmux-red) 45%, var(--cmux-border))" } : {}),
        ...(disabled ? { cursor: "default", opacity: 0.4 } : {}),
      }}
    >
      {children}
    </button>
  );
}

function TabIdentity({
  tab,
  scannedAt,
  detail,
  showActivity = false,
}: {
  tab: SweepTab;
  scannedAt: number;
  detail?: ReactNode;
  showActivity?: boolean;
}) {
  return (
    <div style={{ minWidth: 0 }}>
      <div style={{ fontSize: "var(--cmux-text-11)", color: "var(--cmux-text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {getTabDisplayLabel(tab)}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0, marginTop: 2, fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-tertiary)" }}>
        <span style={{ flex: "none" }}>{shownName(tab.workspaceName)}</span>
        {tab.cwd ? <span aria-hidden="true">·</span> : null}
        {tab.cwd ? (
          <span
            title={tab.cwd}
            aria-label={`作業フォルダ: ${tab.cwd}`}
            style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {shortenCwdFromStart(tab.cwd)}
          </span>
        ) : null}
      </div>
      {showActivity ? (
        <div style={{ display: "flex", gap: 8, minWidth: 0, marginTop: 3, color: "var(--cmux-text-secondary)", fontSize: "var(--cmux-font-size-xs)" }}>
          <span style={{ flex: "none" }}>{formatLastOutputAge(tab.lastOutputAt, scannedAt)}</span>
          <span aria-label={`画面末尾: ${lastMeaningfulTailLine(tab.tail)}`} style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {lastMeaningfulTailLine(tab.tail)}
          </span>
        </div>
      ) : null}
      {detail}
    </div>
  );
}

function SkeletonRows() {
  return (
    <div aria-label="タブを確認中" style={{ display: "grid", gap: 6, padding: "12px 16px" }}>
      {["72%", "55%"].map((width) => (
        <div key={width} style={{ width, height: 18, borderRadius: 4, background: "var(--cmux-hover)", opacity: 0.65 }} />
      ))}
    </div>
  );
}

function verdictInputKey(tab: SweepTab): string {
  return JSON.stringify([tab.sessionId, tab.ownerWindow, tab.nameKey, tab.category, tab.unnamed, tab.label ?? "", tab.cwd ?? "", tab.tail]);
}

const NO_NAME_IDEAS = "名前を提案できるタブがありません";

function nameIdeaFailure(error: unknown, retry: string): string {
  const code = (error as { code?: string } | null)?.code;
  return code === "low_memory" ? `空きメモリが少ないため、名前の提案を止めました。空きが戻ったら「${retry}」を押してください`
    : code === "model_unavailable" ? "名前の案は作れませんでした。設定の「タブの名前」でモデルを選び直してください"
    : `名前の案は作れませんでした。「${retry}」でもう一度作れます`;
}

function tabName(tab: SweepTab): string {
  return getTabDisplayLabel(tab);
}

export function TabSweepPanel({ open, visible, closing = false, onClose, autoReview = null, onConfirmSweep }: TabSweepPanelProps) {
  const verdictInputsRef = useRef(new Map<string, string>());
  const activeJudgeRequestRef = useRef<string | null>(null);
  const focusOnOpenRef = useRef(false);
  const [report, setReport] = useState<SweepReport | null>(null);
  const [verdicts, setVerdicts] = useState<Verdict[]>([]);
  const [nameIdeas, setNameIdeas] = useState<ReadonlyMap<string, { label: string; target: NameIdeaTarget }>>(new Map());
  const [suggesting, setSuggesting] = useState(false);
  const nameRunRef = useRef(0);
  const [selection, setSelection] = useState<ReadonlySet<string>>(() => new Set<string>());
  /** In a review, the rows that may be ticked. */
  const [offered, setOffered] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [judged, setJudged] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [judging, setJudging] = useState(false);
  const [applying, setApplying] = useState(false);
  const [status, setStatus] = useState("タブを確認しています…");
  // Why the automatic review has no verdicts, and what came of asking for names.
  // Kept apart, so that no result hides another.
  const [judgeFailure, setJudgeFailure] = useState<string | null>(null);
  const [nameNote, setNameNote] = useState<string | null>(null);
  const [judgeStartedAt, setJudgeStartedAt] = useState<number | null>(null);
  const [judgeTargetCount, setJudgeTargetCount] = useState(0);
  const [judgeElapsedSeconds, setJudgeElapsedSeconds] = useState(0);
  const [judgeErrorDetail, setJudgeErrorDetail] = useState<string | null>(null);
  // The sweep judgment runs on its own set.
  const aiProvider = useAiSettingsStore((s) => aiFeatureSetFrom(s, "tab_sweep")?.provider ?? s.aiProvider);
  const aiModel = useAiSettingsStore((s) => aiFeatureSetFrom(s, "tab_sweep")?.model ?? "");
  const aiEnabled = useAiSettingsStore((s) => s.aiEnabled);
  // Manual suggestions use this set even when the automatic switch is off.
  const namingOn = useAiSettingsStore((s) => s.aiEnabled && s.tabNamingAiEnabled !== false);
  const namingProvider = useAiSettingsStore((s) => aiFeatureSetFrom(s, "tab_naming")?.provider ?? s.aiProvider);
  const namingModel = useAiSettingsStore((s) => aiFeatureSetFrom(s, "tab_naming")?.model ?? "");
  const namingFamily = useAiSettingsStore((s) => aiFeatureSetFrom(s, "tab_naming")?.family);
  // Codex may have gained a model since the start, and the call will use it.
  useEffect(() => {
    if (open) void refreshCodexModels();
  }, [open]);
  // With no key assigned, name the menu item that does the same.
  const reopenTabShortcut = useKeybindingStore((s) => formatShortcutLabel(s.keybindings["pane.reopen"]) || "タブのメニューの「閉じたタブを開き直す」");

  const dropNameIdeas = useCallback(() => {
    setNameIdeas(new Map());
    setNameNote(null);
    setSuggesting(false);
    return ++nameRunRef.current;
  }, []);
  const closePanel = () => {
    activeJudgeRequestRef.current = null;
    dropNameIdeas();
    onClose();
  };
  useEffect(() => () => {
    activeJudgeRequestRef.current = null;
    nameRunRef.current += 1;
  }, [open, closing, autoReview]);

  const suggestNames = async (tabs: SweepTab[], run: number, manual = false) => {
    const wanted = () => {
      const ai = useAiSettingsStore.getState();
      if (nameRunRef.current !== run || !ai.aiEnabled || (!manual && ai.tabNamingAiEnabled === false)) return false;
      // A different window can change the destination while the judge is running.
      const naming = aiFeatureSetFrom(ai, "tab_naming");
      if (naming?.provider !== namingProvider) return false;
      // Only automatic reviews follow a refreshed Codex family. A button uses the model it showed.
      if (autoReview && !manual && namingProvider === "codex" && namingFamily) return naming.family === namingFamily;
      return naming.model === namingModel;
    };
    if (!tabs.length || (!manual && !namingOn)) return;
    let found = false;
    try {
      if (!wanted()) return;
      setSuggesting(true);
      setNameNote(null);
      const asked = await suggestTabNames(tabs.map((tab) => tab.id), (id, label, target) => {
        const tab = tabs.find((item) => item.id === id);
        if (!wanted() || !tab || !matchesNameIdea(tab, target)) return;
        found = true;
        setNameIdeas((current) => new Map(current).set(id, { label, target }));
      }, wanted, undefined, manual);
      if (wanted() && (manual || (asked && !found))) setNameNote(found ? "名前の案を作りました" : NO_NAME_IDEAS);
    } catch (error) {
      if (wanted()) setNameNote(nameIdeaFailure(error, manual || autoReview ? "名前の提案" : "AIで再判定"));
    } finally {
      if (nameRunRef.current === run) {
        setSuggesting(false);
        if (!wanted()) setNameNote("設定が変わったため、名前の提案を止めました。「タブの名前」の設定を確認してください");
      }
    }
  };

  const rescan = useCallback(async (clearJudge = true): Promise<boolean> => {
    let run = clearJudge ? dropNameIdeas() : nameRunRef.current;
    setScanning(true);
    try {
      const next = await scanTabs();
      if (run !== nameRunRef.current) return false;
      // With no tab left to name, an answer still on its way has no row and no button to point to.
      if (!clearJudge && !sweepJudgeTargets(next).unnamed.length) run = dropNameIdeas();
      const nextRows = buildSweepRows(next);
      setReport(next);
      if (clearJudge) {
        verdictInputsRef.current.clear();
        setVerdicts([]);
        setJudged(false);
        setJudgeErrorDetail(null);
        setSelection(initialSweepSelection(nextRows));
      } else {
        const currentById = new Map(next.tabs.map((tab) => [tab.id, tab]));
        setNameIdeas((current) => new Map([...current].filter(([id, idea]) => {
          const tab = currentById.get(id);
          return tab && matchesNameIdea(tab, idea.target);
        })));
        setVerdicts((current) => current.filter((verdict) => {
          const tab = currentById.get(verdict.id);
          return tab !== undefined
            && verdictInputsRef.current.get(verdict.id) === verdictInputKey(tab);
        }));
        setSelection((current) => retainSweepSelection(current, nextRows));
      }
      setStatus("確認完了");
      return true;
    } catch (error) {
      if (run !== nameRunRef.current) return false;
      setStatus(`確認できませんでした: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      if (run === nameRunRef.current) setScanning(false);
    }
  }, [dropNameIdeas]);

  useEffect(() => {
    if (!open) return;
    focusOnOpenRef.current = true;
  }, [open]);

  useEffect(() => {
    setJudging(false);
    setJudgeStartedAt(null);
    if (!open || closing) return;
    if (autoReview) {
      const run = dropNameIdeas();
      setScanning(false);
      setJudgeErrorDetail(null);
      const unnamed = sweepJudgeTargets(autoReview.report).unnamed;
      const offerNames = (answers: Verdict[]) => {
        const judgedIds = new Set(answers.map((answer) => answer.id));
        void suggestNames(unnamed.filter((tab) => judgedIds.has(tab.id)), run);
      };
      verdictInputsRef.current = new Map(autoReview.report.tabs.map((tab) => [tab.id, verdictInputKey(tab)]));
      setReport(autoReview.report);
      setVerdicts(autoReview.verdicts);
      setJudged(true);
      setSelection(new Set(sweepReviewTargetIds(autoReview.plan)));
      setOffered(new Set(autoReview.offeredIds ?? sweepReviewTargetIds(autoReview.plan)));
      const waiting = "AIで判定中です";
      const done = "AI判定が完了しました。候補と理由を確認してください";
      setJudgeFailure(autoReview.fallbackReason ?? null);
      setStatus(autoReview.fallbackReason ? "" : autoReview.later ? waiting
        : autoReview.verdicts.length ? done : "確認完了");
      if (!autoReview.later && !autoReview.fallbackReason) offerNames(autoReview.verdicts);
      let current = true;
      void autoReview.later?.then((late) => {
        if (!current) return;
        setVerdicts(late.verdicts);
        setOffered((ids) => new Set([...ids, ...late.offeredIds]));
        setSelection((ids) => new Set([...ids, ...late.tickIds]));
        if (late.failure) setJudgeFailure(late.failure);
        setStatus((message) => message !== waiting ? message : late.failure ? "" : done);
        if (!late.failure && nameRunRef.current === run) offerNames(late.verdicts);
      });
      return () => { current = false; };
    }
    setJudgeFailure(null);
    void rescan(true);
  }, [open, closing, autoReview]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open || scanning || !focusOnOpenRef.current) return;
    const panel = document.getElementById("tab-sweep-panel");
    const primary = panel?.querySelector<HTMLButtonElement>(
      'button[data-tab-sweep-primary="true"]:not(:disabled)',
    );
    (primary ?? panel)?.focus();
    focusOnOpenRef.current = false;
  }, [open, report, scanning]);

  useEffect(() => {
    if (!judging || judgeStartedAt === null) return;
    const update = () => setJudgeElapsedSeconds(Math.max(0, Math.floor((Date.now() - judgeStartedAt) / 1000)));
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [judgeStartedAt, judging]);

  useEffect(() => {
    if (!open || closing) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      const panel = document.getElementById("tab-sweep-panel");
      if (event.key !== "Tab" || !panel) return;
      const focusable = [...panel.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
      )];
      if (focusable.length === 0) return;
      // Wrapping follows DOM order; the primary button is only the entry point.
      // (The primary is the footer's close button, which is also the last
      // focusable — using it as the wrap anchor would pin Tab on that one node.)
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const entry = panel.querySelector<HTMLElement>(
        'button[data-tab-sweep-primary="true"]:not(:disabled)',
      ) ?? first;
      if (document.activeElement === panel) {
        event.preventDefault();
        (event.shiftKey ? last : entry).focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [closing, open]);

  const rows = useMemo(() => (
    buildSweepRows(report).map((row) => ({ ...row, selectable: row.selectable && (!autoReview || offered.has(row.tab.id)) }))
  ), [report, autoReview, offered]);
  const verdictById = useMemo(
    () => new Map(verdicts.map((verdict) => [verdict.id, verdict])),
    [verdicts],
  );
  const busy = scanning || judging || applying;
  const unnamed = report ? sweepJudgeTargets(report).unnamed : [];
  const includeNames = namingOn && unnamed.length > 0;
  const judgeNote = formatSweepAiNote("judge", aiProvider, aiModel, aiEnabled,
    includeNames ? { provider: namingProvider, model: namingModel } : undefined);
  const reopenNote = sweepReopenNote(reopenTabShortcut);
  const scannedAt = report?.scannedAt ?? Date.now();
  const selectedCount = useMemo(() => {
    const { deadIds, candidateIds } = splitSweepSelection(selection, rows);
    return deadIds.length + candidateIds.length;
  }, [rows, selection]);
  const judgeableCount = rows.filter(
    (row) => !row.tab.finishedChild && (row.kind === "CANDIDATE" || (row.kind !== "DEAD" && row.tab.unnamed)),
  ).length;

  const runJudge = async () => {
    if (!report || busy) return;
    const targets = sweepJudgeTargets(report);
    const judgeTabs = [...new Map(
      [...targets.candidates, ...targets.unnamed].map((tab) => [tab.id, tab]),
    ).values()];
    const requestId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    activeJudgeRequestRef.current = requestId;
    const run = dropNameIdeas();
    setJudging(true);
    setJudged(false);
    setJudgeErrorDetail(null);
    setJudgeStartedAt(Date.now());
    setJudgeElapsedSeconds(0);
    setJudgeTargetCount(judgeTabs.length);
    setStatus(`${judgeTabs.length}件を判定しています`);
    const ids = judgeTabs.map((tab) => tab.id);
    verdictInputsRef.current = new Map(
      judgeTabs.map((tab) => [tab.id, verdictInputKey(tab)]),
    );
    try {
      const raw = await invoke<string>("run_tab_sweep_judge", {
        prompt: buildJudgePrompt(targets.candidates, targets.unnamed),
        requestId,
      });
      if (activeJudgeRequestRef.current !== requestId || nameRunRef.current !== run) return;
      const parsed = parseJudgeOutputResult(raw, ids);
      if (!parsed.valid) {
        const error = formatJudgeError({ code: "parse_failed", detail: "judge output was not a complete valid JSON array" }, aiProvider);
        setVerdicts([]);
        setJudged(false);
        setJudgeErrorDetail(error.raw);
        setStatus(error.summary);
        return;
      }
      setVerdicts(parsed.verdicts);
      setJudged(true);
      // The judge only proposes ticks — it never removes the user's own choices
      // and never gates the close button.
      setSelection((current) => applyVerdictSelection(current, rows, parsed.verdicts));
      setStatus("AI判定が完了しました。チェックは自由に変えられます");
      // Not awaited: the names must not hold back the ticks or the close button.
      if (includeNames) void suggestNames(targets.unnamed, run);
    } catch (error) {
      if (activeJudgeRequestRef.current !== requestId) return;
      const presentation = formatJudgeError(error, aiProvider);
      setVerdicts([]);
      setJudged(false);
      setJudgeErrorDetail(presentation.raw);
      setStatus(presentation.summary);
    } finally {
      if (activeJudgeRequestRef.current === requestId) {
        activeJudgeRequestRef.current = null;
        setJudging(false);
        setJudgeStartedAt(null);
      }
    }
  };

  const cancelJudge = async () => {
    const requestId = activeJudgeRequestRef.current;
    if (!requestId) return;
    activeJudgeRequestRef.current = null;
    const run = nameRunRef.current;
    setStatus("判定を中止しています…");
    try {
      await invoke<boolean>("abort_tab_sweep_judge", { requestId });
      if (run === nameRunRef.current) setStatus("判定を中止しました。必要なら再実行してください。");
    } catch (error) {
      if (run !== nameRunRef.current) return;
      const presentation = formatJudgeError(error, aiProvider);
      setStatus(presentation.summary);
      setJudgeErrorDetail(presentation.raw);
    } finally {
      if (run === nameRunRef.current) {
        setJudging(false);
        setJudgeStartedAt(null);
        setJudged(false);
        setVerdicts([]);
      }
    }
  };

  const applyAndRefresh = async (
    plan: Parameters<typeof applySweep>[0],
    completion: (result: Awaited<ReturnType<typeof applySweep>>) => string,
  ) => {
    if (busy) return;
    const run = nameRunRef.current;
    setNameNote(null);
    setApplying(true);
    try {
      const result = await applySweep(plan);
      // completion also records the undo snapshot, so it must run on every
      // applied plan — a failed rescan must not swallow the ability to undo.
      const message = completion(result);
      if (nameRunRef.current !== run) return;
      // Accepting a name leaves the verdict valid if nothing else has changed.
      const accepted = result.renamed === 1 ? plan.renames?.[0] : undefined;
      const tab = accepted && report?.tabs.find((row) => row.id === accepted.id);
      if (accepted && tab && verdictInputsRef.current.get(tab.id) === verdictInputKey(tab)) {
        verdictInputsRef.current.set(tab.id, verdictInputKey({ ...tab, label: accepted.label, unnamed: false }));
      }
      const refreshed = await rescan(false);
      if (refreshed) {
        // Close failures and their recovery actions are already in the undo notice.
        const text = result.failed?.length ? message : formatSweepCompletion(message, result);
        setStatus(text);
        void result.settled?.then((final) => {
          setStatus((current) => current === text ? `${final.closed}件閉じました` : current);
        });
      }
    } catch (error) {
      if (nameRunRef.current === run) setStatus(`処理できませんでした: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setApplying(false);
    }
  };

  const closeSelected = () => {
    const { deadIds, candidateIds } = splitSweepSelection(selection, rows);
    if (deadIds.length + candidateIds.length === 0) return;
    if (autoReview) {
      dropNameIdeas();
      onConfirmSweep?.([...deadIds, ...candidateIds]);
      return;
    }
    void applyAndRefresh(
      // Candidates go through the manual channel: the two-scan safety check in
      // applySweep still runs, but no verdict is required to close them.
      { closeDeadTabIds: deadIds, manualCloseCandidateTabIds: candidateIds,
        listed: rows.filter((row) => selection.has(row.tab.id)).map((row) => row.tab) },
      (result) => {
        offerSweepUndo(result);
        return `${result.closed}件閉じました`;
      },
    );
  };

  if (!visible) return null;

  const shownStatus = [status, judgeFailure, nameNote].filter((note): note is string => !!note)
    .map((note, index, notes) => index < notes.length - 1 ? note.replace(/。$/, "") : note).join("。");
  let renderedGroup: SweepGroup | null = null;
  const tickAllChildren = () => setSelection((current) => new Set([
    ...current,
    ...rows.filter((row) => row.group === "CHILD" && row.selectable).map((row) => row.tab.id),
  ]));

  return (
    <OverlayShell
      open={open}
      closing={closing}
      onClose={closePanel}
      size="full"
      ariaLabel="タブ掃除"
      id="tab-sweep-panel"
    >
        <header style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "12px 16px", borderBottom: "1px solid var(--cmux-border)" }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: "var(--cmux-text-14)", fontWeight: 700 }}>{autoReview ? "タブ掃除・終了候補の確認" : "タブ掃除"}</div>
            <div role="status" aria-live="polite" title={shownStatus} style={{ marginTop: 2, fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-secondary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {judging ? `${judgeTargetCount}件を判定中 · ${judgeElapsedSeconds}秒経過` : shownStatus}
            </div>
          </div>
          <div style={{ display: "flex", gap: 6, flex: "none" }}>
            <ActionButton
              disabled={busy || Boolean(autoReview)}
              primary={rows.length === 0}
              onClick={() => void rescan(true)}
            >
              再確認
            </ActionButton>
            <button type="button" tabIndex={-1} aria-label="閉じる" onClick={closePanel} style={{ ...actionButtonStyle, padding: "3px 7px", background: "transparent" }}>×</button>
          </div>
        </header>

        <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
          {autoReview ? null : <AgentDormancyCandidates />}
          {judgeErrorDetail ? (
            <details style={{ margin: "10px 16px 0", padding: "8px 10px", border: "1px solid var(--cmux-border)", borderRadius: 6, fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-secondary)" }}>
              <summary style={{ cursor: "pointer" }}>エラーの詳細</summary>
              <pre style={{ margin: "8px 0 0", maxHeight: 120, overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{judgeErrorDetail}</pre>
            </details>
          ) : null}
          {scanning && !report ? <SkeletonRows /> : null}
          {report && rows.length === 0 ? (
            <div role="status" style={{ padding: "12px 16px", color: "var(--cmux-text-secondary)", fontSize: "var(--cmux-text-11)" }}>
              掃除できるタブはありません
            </div>
          ) : null}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(360px, 1fr))", gap: "8px 12px", padding: "4px 16px 12px" }}>
            {rows.map((row: SweepRow) => {
              const { tab, kind, group, selectable } = row;
              const notes = kind === "LOCKED" && !tab.noConversation ? [] : sweepHoldNotes(tab);
              const checked = selection.has(tab.id);
              const verdict = aiEnabled ? verdictById.get(tab.id) : undefined;
              const idea = nameIdeas.get(tab.id);
              const groupHeader = renderedGroup === group ? null : (
                <div
                  style={{
                    gridColumn: "1 / -1",
                    marginTop: renderedGroup === null ? 8 : 14,
                    marginBottom: 4,
                    fontSize: "var(--cmux-font-size-xs)",
                    letterSpacing: "0.06em",
                    color: "var(--cmux-text-tertiary)",
                    borderBottom: "1px solid var(--cmux-border-hairline)",
                    paddingBottom: 3,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <span>{groupLabels[group]}</span>
                  {group === "CHILD" ? <ActionButton disabled={busy} onClick={tickAllChildren}>まとめて選ぶ</ActionButton> : null}
                </div>
              );
              renderedGroup = group;
              return (
                <Fragment key={tab.id}>
                  {groupHeader}
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "auto minmax(0, 1fr)",
                      gap: 9,
                      alignItems: "start",
                      padding: 10,
                      border: "1px solid var(--cmux-border)",
                      borderRadius: 8,
                      background: "var(--cmux-surface-raised)",
                      opacity: selectable ? 1 : 0.66,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={selectable && checked}
                      disabled={!selectable || busy}
                      aria-label={selectable
                        ? `${tabName(tab)}を閉じる対象にする`
                        : autoReview && kind !== "LOCKED" ? `${tabName(tab)}は今回の終了候補ではありません`
                        : `${tabName(tab)}は閉じられません。理由: ${tab.lockReasons.map((reason) => lockReasonText(tab, reason)).join("・")}`}
                      onChange={(event) => setSelection(
                        (current) => toggleSweepSelection(current, tab.id, event.target.checked),
                      )}
                      style={{ marginTop: 2, cursor: selectable && !busy ? "pointer" : "default" }}
                    />
                    <TabIdentity
                      tab={tab}
                      scannedAt={scannedAt}
                      showActivity={kind !== "DEAD"}
                      detail={(
                        <>
                        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 5, marginTop: 4 }}>
                          {kind === "DEAD" ? <span style={chipStyle}>実行終了</span> : null}
                          {group === "CHILD" && tab.finishedChild?.parentName
                            ? <span style={chipStyle}>{`親: ${tab.finishedChild.parentName}`}</span>
                            : null}
                          {notes.map((note) => <span key={note} style={chipStyle}>{note}</span>)}
                          {kind === "LOCKED"
                            ? tab.lockReasons.map((reason) => (
                              <span key={reason} style={chipStyle}>{lockReasonText(tab, reason)}</span>
                            ))
                            : null}
                          {verdict && verdict.verdict !== "unknown" ? (
                            <span style={{ ...chipStyle, color: "var(--cmux-accent-text)" }}>{verdictLabels[verdict.verdict]}{autoReview ? ` (${verdict.verdict})` : ""}</span>
                          ) : null}
                          {idea && matchesNameIdea(tab, idea.target) ? (
                            <>
                              <span style={{ fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-accent-text)" }}>{`タブ名の案: ${idea.label}`}</span>
                              <ActionButton
                                disabled={busy}
                                ariaLabel={`${tabName(tab)}に${idea.label}を適用`}
                                onClick={() => void applyAndRefresh(
                                  { renames: [{ id: tab.id, label: idea.label, whole: true, target: idea.target }] },
                                  (result) => `${result.renamed}件のタブ名を変更しました`,
                                )}
                              >
                                この名前にする
                              </ActionButton>
                            </>
                          ) : null}
                        </div>
                        {group !== "CHILD" && (verdict?.reason || (autoReview && (kind === "DEAD" || verdict))) ? (
                          <div style={{ marginTop: 4, fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-secondary)" }}>
                            理由: {verdict?.reason ?? (kind === "DEAD" ? "このタブのプログラムは終了しています" : verdict?.verdict === "done_waiting" ? "AI は入力待ちの画面から、作業が終わったと判断しました" : "AIが終了候補として選んでいません")}
                          </div>
                        ) : null}
                        {autoReview && selectable ? (
                          <div style={{ marginTop: 4, fontSize: "var(--cmux-font-size-xs)", color: "var(--cmux-text-secondary)" }}>
                            {kind === "DEAD" || tab.processStatusReason === "no_live_pty_session" || tab.processStatusReason === "snapshot_unavailable"
                              ? "タブを閉じます。記録は残ります"
                              : "実行中のプログラムを止めてタブを閉じます。記録は残ります"}
                          </div>
                        ) : null}
                        </>
                      )}
                    />
                  </div>
                </Fragment>
              );
            })}
          </div>
          <PaneLeftoverProcesses active={open && !closing} />
        </div>

        <footer style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8, padding: "10px 16px", borderTop: "1px solid var(--cmux-border)" }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 6 }}>
              {judging ? (
                <ActionButton danger onClick={() => void cancelJudge()}>中止</ActionButton>
              ) : (
                <ActionButton
                  disabled={busy || Boolean(autoReview) || judgeableCount === 0 || !aiEnabled}
                  title={!aiEnabled ? aiSettingsStrings.disabledReason
                    : `完了した候補にチェックを足します。今のチェックは外さず、タブも閉じません。\n${judgeNote}`
                      + (includeNames ? `\n名前の提案に送る物は、${featuresStrings.functions.tab_naming.sent}です。` : "")}
                  onClick={() => void runJudge()}
                >
                  {judgeErrorDetail || judged ? "AIで再判定" : "AIで完了候補を選ぶ"}
                </ActionButton>
              )}
              {unnamed.length ? (
                <ActionButton
                  disabled={busy || suggesting || !aiEnabled}
                  title={formatSweepAiNote("naming", namingProvider, namingModel, aiEnabled)}
                  onClick={() => void suggestNames(unnamed, dropNameIdeas(), true)}
                >
                  {suggesting ? "名前を考えています…" : "名前の提案"}
                </ActionButton>
              ) : null}
            </div>
            {/* Two lines at most: what leaves this PC, and how to get a tab back. */}
            <div data-sweep-notes style={{ fontSize: "var(--cmux-font-size-xs)", lineHeight: 1.35, color: "var(--cmux-text-tertiary)" }}>
              <div title={judgeNote} style={noteStyle}>{judgeNote}</div>
              <div title={reopenNote} style={noteStyle}>{reopenNote}</div>
            </div>
          </div>
          <div style={{ display: "flex", gap: 6 }}>
          {autoReview ? <ActionButton onClick={closePanel}>キャンセル</ActionButton> : null}
          <ActionButton
            danger
            primary={selectedCount > 0}
            disabled={busy || selectedCount === 0}
            ariaLabel={`選択した${selectedCount}件のタブを閉じる。${reopenTabShortcut}で記録を復元できます`}
            onClick={closeSelected}
          >
            {`${autoReview ? "確認して" : "選択した"}${selectedCount}件を閉じる`}
          </ActionButton>
          </div>
        </footer>
    </OverlayShell>
  );
}
