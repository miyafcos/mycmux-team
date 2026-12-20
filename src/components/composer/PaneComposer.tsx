import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { appendPresendLine } from "../../lib/presendReading";
import { usePresendReading } from "./usePresendReading";
import { PresendReadingPanel } from "./PresendReadingPanel";

import {
  buildComposerPayload,
  MAX_SEND_CHARS,
  composerKeyIntent,
  resolveComposerAgentLabelKind,
  resolveComposerTarget,
  type ComposerTargetInput,
} from "../../lib/composerSend";
import { eraseSequenceFor, resetSessionDraft, restorableText, sessionDraft } from "../../lib/inputLineDraft";
import { focusController } from "../../lib/focusController";
import { handleSocketCommand } from "../layout/socketCommands";
import { DASHBOARD_IMAGE_DRAFT_WARNING, isRecoverablePaneSend, sameAnswerConversation, useComposerStore, type PaneSendResult } from "../../stores/composerStore";
import { useLiveBriefStore } from "../../stores/liveBriefStore";
import { useToastStore } from "../../stores/toastStore";
import { COMPOSER_LINE_HEIGHT, COMPOSER_MAX_ROWS, COMPOSER_PLACEHOLDER, TARGET_LABEL } from "./composerLook";
import "./composer.css";

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The part of pane.send_text's reply this composer acts on. */
interface PaneSendOutcome {
  confirmed?: boolean;
  reason?: string;
  sent?: boolean;
  message?: string;
  textWritten?: boolean;
  writeMayHaveOccurred?: boolean;
}

export interface PaneComposerProps {
  sessionId: string;
  presendVisible?: boolean;
  /** Enough of the pane's launch parameters to tell which program reads the input. */
  target: ComposerTargetInput;
}

/**
 * The pane's own input line: a real textarea, so selecting a phrase and typing
 * over it works the way it does everywhere else. The pane's program only ever
 * sees the finished text, sent as the keystrokes that program understands.
 */
export function PaneComposer({ sessionId, target, presendVisible = true }: PaneComposerProps) {
  const draft = useComposerStore((state) => state.draftBySession[sessionId] ?? "");
  const setDraft = useComposerStore((state) => state.setDraft);
  const clearDraft = useComposerStore((state) => state.clearDraft);
  const recoverySource = useComposerStore((state) => {
    const drafts = state.paneSendsBySession[sessionId];
    if (drafts?.some(draft => draft.reloadOrigin && isRecoverablePaneSend(draft))) return "reload";
    return drafts?.some(isRecoverablePaneSend) ? "tearout" : null;
  });
  const [focused, setFocused] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const appendedCaret = useRef<number | null>(null);
  /** True between issuing an adopt's erase and that erase landing. */
  const adoptingRef = useRef(false);

  const resolved = resolveComposerTarget(target);
  const presend = usePresendReading(sessionId, draft, resolved, presendVisible);
  // The badge names the agent; the payload follows the input shape it shares.
  const label = TARGET_LABEL[resolveComposerAgentLabelKind(target)];
  const payload = buildComposerPayload({ text: draft, target: resolved });
  const canSend = payload.body.length > 0;

  // Grow with the text, then scroll: the terminal keeps the rest of the pane.
  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(textarea.scrollHeight, COMPOSER_LINE_HEIGHT * COMPOSER_MAX_ROWS)}px`;
  }, [draft]);

  useEffect(() => {
    const focus = (event: Event): void => {
      if ((event as CustomEvent<{ sessionId: string }>).detail?.sessionId !== sessionId) return;
      textareaRef.current?.focus();
    };
    window.addEventListener("mycmux:composer-focus", focus);
    return () => window.removeEventListener("mycmux:composer-focus", focus);
  }, [sessionId]);

  useLayoutEffect(() => {
    if (appendedCaret.current === null) return;
    const caret = appendedCaret.current;
    appendedCaret.current = null;
    textareaRef.current?.focus();
    textareaRef.current?.setSelectionRange(caret, caret);
  }, [draft]);

  const editDraft = (next: string): void => {
    if (next === (useComposerStore.getState().draftBySession[sessionId] ?? "")) return;
    presend.recordEdit(next);
    setDraft(sessionId, next);
  };

  const appendReading = (kind: "assumption" | "missing", value: string): void => {
    const current = useComposerStore.getState().draftBySession[sessionId] ?? "";
    const next = appendPresendLine(current, kind, value);
    appendedCaret.current = next.length;
    editDraft(next);
  };

  /** Every byte this composer puts into the pane goes through here. */
  const writeToPane = (text: string, submit = false): Promise<PaneSendOutcome> =>
    handleSocketCommand("pane.send_text", {
      sessionId,
      text,
      ...(submit ? { enter: true } : {}),
    }) as Promise<PaneSendOutcome>;

  const returnToTerminal = (): void => {
    // Blur first: the refocus retries bail out while the composer holds focus.
    textareaRef.current?.blur();
    focusController.focusSessionSoon(sessionId);
  };

  const adoptPendingLine = (): void => {
    // Only a draft we mirrored keystroke for keystroke can be moved safely; if
    // the line was edited in ways we cannot model, leave the pane alone. A TUI
    // rewrites its own input line, so our mirror can read clean while the real
    // line holds something else — erasing that would eat the user's text.
    if (resolved !== "shell") return;
    // The mirror is only cleared once the erase lands, so a blur/focus inside
    // that window would read the same pending line and fire a second set of
    // backspaces -- which would eat the characters the first set uncovered.
    if (adoptingRef.current) return;
    const pending = sessionDraft(sessionId);
    const text = restorableText(pending);
    if (!text) return;
    const before = draft;
    adoptingRef.current = true;
    // Same route as send(), so the erase can never overtake the message that
    // follows it: pane.send_text serialises per session, the terminal's own
    // input queue is a separate lane and mixing the two loses that ordering.
    //
    // The text moves only once the erase has actually landed. Moving it first
    // and erasing in the background leaves the line in the pane *and* in the
    // editor when the write fails, and the next send submits it twice.
    void writeToPane(eraseSequenceFor(pending)).then(() => {
      // The line may be a password that never showed on screen. From here this
      // window stores nothing of the session, and its stored value is removed.
      useComposerStore.getState().markSessionUnpersisted(sessionId);
      resetSessionDraft(sessionId);
      // The pane's line was typed before any of this, so it goes after whatever
      // the editor already held and before anything typed during the wait.
      const current = useComposerStore.getState().draftBySession[sessionId] ?? "";
      const duringWait = current.startsWith(before) ? current.slice(before.length) : current;
      setDraft(sessionId, `${before}${text}${duringWait}`);
    }).catch((error: unknown) => {
      useToastStore.getState().pushToast(
        `端末の入力を下書きに移せませんでした: ${errorText(error)}`,
        "error",
      );
    }).finally(() => {
      adoptingRef.current = false;
    });
  };

  const send = (): void => {
    if (!canSend) return;
    const composer = useComposerStore.getState();
    if (composer.dashboardImagesBySession[sessionId]?.length) {
      useToastStore.getState().pushToast(DASHBOARD_IMAGE_DRAFT_WARNING, "warning");
      return;
    }
    if (composer.commandKindBySession[sessionId] === "answer-forward"
      && !sameAnswerConversation(composer.questionGuardBySession[sessionId], useLiveBriefStore.getState().briefsBySession[sessionId])) {
      useToastStore.getState().pushToast("回答先を確認できません。ダッシュボードの列で宛先と文を確認してください。", "warning");
      return;
    }
    if (payload.body.length > MAX_SEND_CHARS) {
      useToastStore.getState().pushToast(
        `長すぎて送れません (${payload.body.length.toLocaleString()}文字・上限 ${MAX_SEND_CHARS.toLocaleString()})`,
        "warning",
      );
      return;
    }
    const sent = draft;
    // pane.send_text, not a raw pair of writes: it writes the body, waits for
    // the pane to echo it, and only then sends the submit key as its own write.
    // The raw route queued both, and the queue batches whatever is pending into
    // one PTY write -- so whenever another write was already in flight the agent
    // received the paste and the Enter in a single read, committed the Enter
    // against an input line that had not caught up yet, and the message was
    // gone (2026-09-02). The dashboard reply box has always used this route.
    // recentInput / turn markers are recorded by the handler, not here.
    const recovery = useComposerStore.getState().beginPaneSend(sessionId, sent);
    let result: PaneSendResult = "unconfirmed";
    resetSessionDraft(sessionId);
    clearDraft(sessionId);
    // Focus goes back only once the message is committed. Handing it to the
    // terminal first reopens the same wound in a narrower window: keystrokes
    // ride the terminal's own queue, so anything typed between the body and the
    // submit key lands inside the line about to be submitted.
    void writeToPane(payload.body, true).then((outcome) => {
      if (outcome?.sent === false) {
        if (!outcome.textWritten && !outcome.writeMayHaveOccurred) result = "restore";
        useToastStore.getState().pushToast(outcome.message ?? "送信を止めました。このタブの端末で質問や承認の依頼を確認してください。", "warning");
        return;
      }
      // Only when the operator has not started the next message. Waiting for the
      // send and *then* taking focus is worse than never taking it: the typing
      // already in progress gets cut in half, with the first part in the editor
      // and the rest going straight to the PTY.
      if (!useComposerStore.getState().draftBySession[sessionId]) returnToTerminal();
      // Resolving is not the same as landing: an unmounted or unreadable pane
      // comes back ok:false, and staying quiet there is the silence this whole
      // change exists to remove.
      if (outcome?.confirmed === true) {
        result = "sent";
      } else {
        useToastStore.getState().pushToast(
          outcome?.message ?? `送信を確認できませんでした${outcome?.reason ? ` (${outcome.reason})` : ""}。再送せず、タブの入力行を確認してください`,
          "warning",
        );
      }
    }).catch((error: unknown) => {
      // Restore even though a failure after the body write leaves the text in
      // the pane too: a visible duplicate can be deleted, a silently dropped
      // message cannot be recovered.
      // ponytail: one attempt, no backpressure retry. The old raw route retried
      // a congested write forever and said nothing; this one gives up and hands
      // the text back. Add a bounded retry on PTY_INPUT_BACKPRESSURE if pastes
      // near MAX_SEND_CHARS start bouncing in practice.
      result = "restore";
      useToastStore.getState().pushToast(`送信できませんでした: ${errorText(error)}`, "error");
    }).finally(() => {
      useComposerStore.getState().finishPaneSend(recovery, result);
    });
  };

  return (
    <div
      data-livebrief-interactive="true"
      data-composer-session={sessionId}
      className="cmux-composer-root"
    >
      {presend.enabled ? (
        <PresendReadingPanel reading={presend.reading} pending={presend.pending}
          waitingForAgent={presend.waitingForAgent} tabEnabled={presend.tabEnabled} pause={presend.pause}
          onToggle={presend.toggle} onAppend={appendReading} />
      ) : null}
      {recoverySource ? (
        <div className="cmux-composer-recovery">
          <span>{recoverySource === "reload"
            ? "画面を読み込み直す前の入力が残っています。すでに送ったか、タブの入力行に残っているかを確認してください。"
            : "タブを移動したときに送信を確認できなかった本文があります。タブの入力行を確認してください。"}</span>
          <button type="button" onClick={() => useComposerStore.getState().restoreMovedPaneSends(sessionId)}>
            下書きに戻す
          </button>
          {recoverySource === "reload" ? (
            <button type="button" onClick={() => useComposerStore.getState().discardReloadedPaneSends(sessionId)}>
              捨てる
            </button>
          ) : null}
        </div>
      ) : null}
      <div className={`cmux-composer-shell${focused ? " is-focused" : ""}`}>
        <span className="cmux-composer-badge">{label}</span>
        <textarea
          ref={textareaRef}
          rows={1}
          value={draft}
          aria-label={`${label} へ送るメッセージ`}
          placeholder={COMPOSER_PLACEHOLDER}
          onChange={(event) => editDraft(event.target.value)}
          onCompositionStart={presend.compositionStart}
          onCompositionEnd={event => presend.compositionEnd(event.currentTarget.value)}
          onFocus={() => { setFocused(true); adoptPendingLine(); }}
          onBlur={() => setFocused(false)}
          onKeyDown={(event) => {
            const intent = composerKeyIntent({
              key: event.key,
              shiftKey: event.shiftKey,
              ctrlKey: event.ctrlKey,
              altKey: event.altKey,
              metaKey: event.metaKey,
              isComposing: event.nativeEvent.isComposing,
              keyCode: event.nativeEvent.keyCode,
            });
            if (intent === "none" || intent === "newline") return;
            event.preventDefault();
            event.stopPropagation();
            if (intent === "close") returnToTerminal();
            else send();
          }}
          className="cmux-composer-field"
        />
        {/* Always mounted: a button that appears under the cursor turns a tap
            meant for the caret into a send. */}
        <button
          type="button"
          onClick={send}
          disabled={!canSend}
          aria-label="送信"
          className="cmux-composer-send"
        >
          ↵
        </button>
      </div>
      {/* The row keeps its height whether or not the hint is showing, so
          focusing the composer never resizes the terminal above it. */}
      <div className={`cmux-composer-hint${focused ? " is-visible" : ""}`}>
        <span>Shift+Enter で改行・Esc で端末へ</span>
        {payload.foldedNewlines ? <span>改行を半角スペースにして1行で送ります</span> : null}
      </div>
    </div>
  );
}
