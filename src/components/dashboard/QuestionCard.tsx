import { useEffect, useMemo } from "react";
import { Info, MessageSquareReply } from "lucide-react";
import { DashboardGlyph, DashboardIconButton, DashboardStatusMark } from "./DashboardUi";
import type { MouseEvent } from "react";

import { targetKey, type LiveSessionBrief, type SemanticEventEnvelope, type TranscriptDescriptor } from "../../lib/livebrief";
import type { AskOption, AskScreen } from "../../lib/askQuestionScan";
import type { SessionAttention } from "../../stores/sessionAttentionStore";
import {
  type AskQuestionSessionState,
  checkedOptionIndexes,
  questionKey,
  useAskQuestionStore,
} from "../../stores/askQuestionStore";
import { dashboardStrings } from "./dashboardStrings";
import {
  chooseOption,
  interventionResultText,
  isInterventionConflict,
  questionModel,
  useInterventionFeedbackStore,
} from "./interventionRouting";
import {
  isAskQuestionBusy,
  submitAskQuestionChoice,
  submitAskQuestionMultiSelect,
  submitAskQuestionReview,
  toggleAskQuestionDraft,
} from "./askQuestionRouting";

/** 番号キー (1/2/3) で撃てる上限。これを超えたらヒントを出さない。 */
const NUMBER_KEY_LIMIT = 3;

function stop(event: MouseEvent) {
  event.stopPropagation();
}

export function isInitialQuestionReadFailure(session: AskQuestionSessionState | undefined): boolean {
  return session?.stopReason === "read_failure" && session.revision === 0 && !session.screen
    && !session.inFlight && session.confirmedStage === "idle";
}

function optionAriaName(option: AskOption): string {
  if (option.role === "submit") return "回答を送る";
  return `選択肢 ${option.index}`;
}

function AskScreenCard({
  displayed,
  sessionId,
  screen,
  targetLabel,
  compact,
  onChooseOption,
}: {
  displayed?: TranscriptDescriptor;
  sessionId: string;
  screen: AskScreen;
  targetLabel: string;
  compact: boolean;
  onChooseOption?: (index: number) => void;
}) {
  const session = useAskQuestionStore((state) => state.bySession[sessionId]);
  const inFlight = session?.inFlight ?? false;
  const stopReason = session?.stopReason ?? null;
  const key = questionKey(screen);
  const draftChecked = session?.draftChecked[key];
  const checked = new Set(draftChecked ?? checkedOptionIndexes(screen));
  const disabled = inFlight;
  const numberedOptions = screen.kind === "review"
    ? screen.options.filter((option) => option.index === 1 && option.role === "submit")
    : screen.options.filter((option) => option.index !== null && option.role === "option");
  const submitRow = screen.options.find((option) => option.role === "submit" && option.index === null);
  const reviewSubmit = screen.kind === "review"
    ? screen.options.find((option) => option.index === 1 && option.role === "submit")
    : undefined;

  const binding: [] | [{ displayed: TranscriptDescriptor }] = displayed ? [{ displayed }] : [];
  const runChoice = (index: number) => {
    if (isAskQuestionBusy(sessionId)) return;
    if (onChooseOption) { onChooseOption(index); return; }
    if (screen.kind === "review") {
      if (index === 1 && reviewSubmit) void submitAskQuestionReview(sessionId, ...binding);
      return;
    }
    if (screen.multiSelect) {
      toggleAskQuestionDraft(sessionId, index);
      return;
    }
    void submitAskQuestionChoice(sessionId, index, ...binding);
  };

  return <section
    id={!compact ? `dashboard-question-${sessionId}` : undefined}
    data-dashboard-question={!compact ? sessionId : undefined}
    data-ask-question-session={sessionId}
    data-livebrief-interactive="true"
    tabIndex={0}
    role="group"
    aria-label={`${screen.question} の回答`}
    className={`cmux-dashboard-qcard${compact ? " is-compact" : ""}`}
    onDoubleClick={stop}
  >
    {compact ? null : <div className="cmux-dashboard-qcard-head">
      <DashboardStatusMark state="needsHuman" label={dashboardStrings.liveBriefQuestionLabel} />
      <span>{targetLabel}</span>
    </div>}
    {screen.header ? <div className="cmux-dashboard-qcard-header" data-ask-question-header>{screen.header}</div> : null}
    {screen.tabs.length ? <div className="cmux-dashboard-qcard-tabs" role="list" aria-label="質問の切り替え">
      {screen.tabs.map((tab) => <span
        key={tab.label}
        role="listitem"
        data-ask-question-tab={tab.label}
        data-answered={tab.answered ? "true" : "false"}
        data-active={tab.active ? "true" : "false"}
        className={`cmux-dashboard-qcard-tab${tab.active ? " is-active" : ""}${tab.answered ? " is-answered" : ""}`}
      >{tab.answered ? "☑" : "☐"} {tab.label}</span>)}
      <span className="cmux-dashboard-qcard-tab-progress" data-ask-question-tab-progress>
        {dashboardStrings.askQuestionTabProgress(
          screen.tabs.filter((tab) => tab.answered).length,
          screen.tabs.length,
        )}
      </span>
    </div> : null}
    <div className="cmux-dashboard-qcard-prompt">{screen.question}</div>
    {numberedOptions.length ? <div className="cmux-dashboard-qcard-options">
      {numberedOptions.map((option) => {
        const isChecked = option.index !== null && checked.has(option.index);
        return <button
          key={`${option.index}:${option.label}`}
          type="button"
          disabled={disabled}
          className={`cmux-dashboard-qcard-option${isChecked ? " is-checked" : ""}${option.current ? " is-current" : ""}`}
          style={{ opacity: disabled ? 0.55 : 1, ...(compact ? { maxWidth: "100%", flexWrap: "wrap", overflowWrap: "anywhere" } as const : {}) }}
          aria-label={optionAriaName(option)}
          aria-pressed={screen.multiSelect ? isChecked : undefined}
          data-ask-question-option={option.index}
          onClick={(event) => {
            stop(event);
            if (!onChooseOption) event.currentTarget.blur();
            if (
              option.index !== null
              && (option.role === "option" || (screen.kind === "review" && option.index === 1 && option.role === "submit"))
            ) {
              runChoice(option.index);
            }
          }}
        >
          <span className="cmux-dashboard-qcard-badge">{option.index}</span>
          <span>{screen.multiSelect ? `${isChecked ? "[✔]" : "[ ]"} ${option.label}` : option.label}</span>
          {option.description ? <span className="cmux-dashboard-qcard-desc">{option.description}</span> : null}
        </button>;
      })}
    </div> : null}
    {compact ? null : <div className="cmux-dashboard-qcard-footer">
      {submitRow ? <button
        type="button"
        disabled={disabled}
        className="cmux-dashboard-qcard-option"
        style={{ opacity: disabled ? 0.55 : 1, ...(compact ? { maxWidth: "100%", flexWrap: "wrap", overflowWrap: "anywhere" } as const : {}) }}
        aria-label="回答を送る"
        data-ask-question-submit="true"
        onClick={(event) => {
          stop(event);
          event.currentTarget.blur();
          if (isAskQuestionBusy(sessionId)) return;
          void submitAskQuestionMultiSelect(sessionId, ...binding);
        }}
      >{dashboardStrings.askQuestionSubmit}</button> : null}
      {screen.kind !== "review" && !screen.multiSelect && numberedOptions.length && numberedOptions.length <= NUMBER_KEY_LIMIT
        ? <DashboardGlyph icon={Info} label={dashboardStrings.numberKeyHint} className="cmux-dashboard-qcard-hint" />
        : null}
    </div>}
    {inFlight
      ? <div className="cmux-dashboard-qcard-result" role="status" aria-label="質問の状態" aria-live="polite"><DashboardStatusMark state="sending" label={dashboardStrings.askQuestionSending} /></div>
      : null}
    {stopReason
      ? <div className="cmux-dashboard-qcard-result is-error" role="status" aria-label="回答の送信が止まった理由"><DashboardStatusMark state="error" label={dashboardStrings.askQuestionStopReason(stopReason)} /></div>
      : null}
  </section>;
}

/**
 * 「エージェントが今なにを聞いているか」と、その場で答えるボタン。
 * 一覧行 (compact) と詳細フッタ (フル) の両方で同じものを出す。
 * Claude の画面由来質問があればそちらを優先し、無ければ livebrief に落とす。
 */
export function QuestionCard({
  displayed,
  brief,
  events,
  targetLabel,
  onFocusComposer,
  compact = false,
  sessionId,
  attention: _attention,
  onChooseOption,
  preparingConversation = false,
  terminalActionShown = false,
}: {
  displayed?: TranscriptDescriptor;
  brief: LiveSessionBrief | undefined;
  events: readonly SemanticEventEnvelope[] | undefined;
  targetLabel: string;
  onFocusComposer: (brief: LiveSessionBrief | undefined) => void;
  compact?: boolean;
  sessionId?: string;
  attention?: SessionAttention;
  onChooseOption?: (index: number) => void;
  preparingConversation?: boolean;
  terminalActionShown?: boolean;
}) {
  const resolvedSessionId = sessionId ?? brief?.ptySessionId;
  const askSession = useAskQuestionStore((state) => (
    resolvedSessionId ? state.bySession[resolvedSessionId] : undefined
  ));
  const screen = askSession?.screen ?? null;
  const screenIsCanonical = Boolean(
    screen
    && (!_attention || _attention.kind === "input"),
  );
  const model = useMemo(() => questionModel(brief, events), [brief, events]);
  const key = brief ? targetKey(brief) : null;
  const inFlight = useInterventionFeedbackStore((state) => (key ? state.inFlightByTarget[key] ?? false : false));
  const result = useInterventionFeedbackStore((state) => (key ? state.resultByTarget[key] : undefined));

  useEffect(() => {
    if (resolvedSessionId && screenIsCanonical) useAskQuestionStore.getState().markRead(resolvedSessionId);
  }, [resolvedSessionId, screenIsCanonical]);

  if (resolvedSessionId && screen && screenIsCanonical) {
    return <AskScreenCard
      displayed={displayed}
      sessionId={resolvedSessionId}
      screen={screen}
      targetLabel={targetLabel}
      compact={compact}
      onChooseOption={onChooseOption}
    />;
  }

  if (resolvedSessionId && askSession?.stopReason) {
    const initialReadFailure = isInitialQuestionReadFailure(askSession);
    if (initialReadFailure && !model) {
      const pending = brief?.pendingInputKind || _attention?.kind === "input" || _attention?.kind === "approval";
      if (!pending || preparingConversation || terminalActionShown) return null;
    }
    return <section
      id={!compact ? `dashboard-question-${resolvedSessionId}` : undefined}
      data-dashboard-question={!compact ? resolvedSessionId : undefined}
      data-ask-question-session={resolvedSessionId}
      className={`cmux-dashboard-qcard${compact ? " is-compact" : ""}`}
    >
      {initialReadFailure ? <div role="status">
        {model ? <div className="cmux-dashboard-qcard-prompt">{model.prompt}</div> : null}
        {!terminalActionShown ? <div className="cmux-dashboard-qcard-result">{dashboardStrings.askQuestionUseTerminal}</div> : null}
      </div> : <div className="cmux-dashboard-qcard-result is-error" role="status" aria-label="回答の送信が止まった理由">
        <DashboardStatusMark state="error" label={dashboardStrings.askQuestionStopReason(askSession.stopReason)} />
      </div>}
    </section>;
  }

  if (!model) return null;
  const disabled = inFlight || !model.canSend;
  const resultText = result ? interventionResultText(result) : null;
  // Blurring this column's editor shrinks its hint row and can move the
  // answer button out from under the pointer between mousedown and click.
  const keepComposerFocus = (event: MouseEvent<HTMLButtonElement>) => {
    const field = document.activeElement;
    if (event.button === 0 && !compact && resolvedSessionId && field instanceof HTMLTextAreaElement
      && field.dataset.dashboardComposerSession === resolvedSessionId) event.preventDefault();
  };

  return <section
    id={!compact && brief ? `dashboard-question-${brief.ptySessionId}` : undefined}
    data-dashboard-question={!compact ? brief?.ptySessionId : undefined}
    tabIndex={compact ? undefined : 0}
    data-livebrief-interactive="true"
    className={`cmux-dashboard-qcard${compact ? " is-compact" : ""}`}
    onDoubleClick={stop}
  >
    {compact ? null : <div className="cmux-dashboard-qcard-head">
      <DashboardStatusMark state="needsHuman" label={dashboardStrings.liveBriefQuestionLabel} />
      <span>{targetLabel}</span>
    </div>}
    <div className="cmux-dashboard-qcard-prompt">{model.prompt}</div>
    {model.options.length ? <div className="cmux-dashboard-qcard-options">
      {model.options.map((option, index) => <button
        key={option.id}
        type="button"
        disabled={disabled}
        className="cmux-dashboard-qcard-option"
        style={{ opacity: disabled ? 0.55 : 1, ...(compact ? { maxWidth: "100%", flexWrap: "wrap", overflowWrap: "anywhere" } as const : {}) }}
        onMouseDown={keepComposerFocus}
        onClick={(event) => { stop(event); event.currentTarget.blur(); void chooseOption(brief, option.id); }}
      >
        <span className="cmux-dashboard-qcard-badge">{index + 1}</span>
        <span>{option.label}</span>
      </button>)}
    </div> : null}
    {compact ? null : <div className="cmux-dashboard-qcard-footer">
      <DashboardIconButton icon={MessageSquareReply} label={dashboardStrings.otherFreeText}
        disabled={inFlight}
        className="cmux-dashboard-qcard-other"
        style={{ opacity: inFlight ? 0.55 : 1 }}
        onMouseDown={keepComposerFocus}
        onClick={(event) => { stop(event); onFocusComposer(brief); }}
      />
      {model.options.length && model.options.length <= NUMBER_KEY_LIMIT
        ? <DashboardGlyph icon={Info} label={dashboardStrings.numberKeyHint} className="cmux-dashboard-qcard-hint" />
        : null}
    </div>}
    {resultText
      ? <div className={`cmux-dashboard-qcard-result${isInterventionConflict(result) ? " is-error" : ""}`} title={resultText}><DashboardStatusMark state={result?.type === "confirmed" ? "sent" : result?.type === "busy" || result?.type === "writtenAwaitingEvidence" ? "sending" : result?.type === "conflict" || result?.type === "rejectedBeforeWrite" ? "error" : "unknown"} label={resultText} /></div>
      : null}
  </section>;
}
