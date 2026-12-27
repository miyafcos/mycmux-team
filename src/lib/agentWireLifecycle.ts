export const TRIAL_STOP_UNCONFIRMED = "trial_conversation_stop_unconfirmed";
export const TRIAL_ACCOUNT_DRAFTS_UNCONFIRMED = "trial_account_drafts_unconfirmed";
/**
 * A child of the agent could not be shown to have stopped (DESIGN-C3 §3.2). Codex keeps the code it had
 * before the other agents, which the others extend: compare whole codes, never by `includes`.
 */
export const TRIAL_STOP_UNCONFIRMED_BY_AGENT: ReadonlyMap<string, string> = new Map([
  [TRIAL_STOP_UNCONFIRMED, "Codex"],
  ["trial_conversation_stop_unconfirmed_gemini", "Gemini"],
  ["trial_conversation_stop_unconfirmed_grok", "Grok"],
  ["trial_conversation_stop_unconfirmed_claude", "Claude"],
  ["trial_conversation_stop_unconfirmed_claude-codex", "claude-codex"],
]);

export function isTrialStopUnconfirmed(code: unknown): code is string {
  return typeof code === "string" && TRIAL_STOP_UNCONFIRMED_BY_AGENT.has(code);
}

/** The words for one of the stop refusals, naming its agent. */
export function trialStopUnconfirmedMessageFor(code: string): string | undefined {
  const agent = TRIAL_STOP_UNCONFIRMED_BY_AGENT.get(code);
  return agent
    ? `${agent} の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。`
    : undefined;
}

/**
 * The stop of this boot's child waits only for what runs in the agent's conversations: a turn, a request
 * waiting for an answer, or a conversation being opened. It ends by itself (review SA2-07).
 */
export const TRIAL_STOP_WAITING_BY_AGENT: ReadonlyMap<string, string> = new Map([
  ["trial_conversation_stop_waiting_codex", "Codex"],
  ["trial_conversation_stop_waiting_gemini", "Gemini"],
  ["trial_conversation_stop_waiting_grok", "Grok"],
  ["trial_conversation_stop_waiting_claude", "Claude"],
  ["trial_conversation_stop_waiting_claude-codex", "claude-codex"],
]);

/** The words for one of the waiting stops, naming its agent. */
export function trialStopWaitingMessageFor(code: string): string | undefined {
  const agent = TRIAL_STOP_WAITING_BY_AGENT.get(code);
  return agent
    ? `${agent} の会話が応答中・返答待ち・準備中のどれかのため、中止しました。終わってから、もう一度お試しください。`
    : undefined;
}

/**
 * Another reservation is under way: an update, quitting, a restart, or a close of tabs or of a window
 * (an account switch names its agent instead). Review F-05.
 */
export const TRIAL_LIFECYCLE_BUSY = "trial_lifecycle_busy";
export const trialLifecycleBusyMessage =
  "会話の表示で、更新・終了・再起動・タブやウィンドウを閉じる処理のどれかが進んでいます。終わってから、もう一度お試しください。";

/** The reservation's task could not be finished; nothing changed, and another try may go ahead (review SA2-05). */
export const TRIAL_LIFECYCLE_FAILED = "trial_lifecycle_failed";
export const trialLifecycleFailedMessage =
  "会話の表示の処理を始められなかったため、中止しました。もう一度お試しください。";

/**
 * The ledger of the conversation view could not be read, so the operation is held. A boot that cannot
 * open it runs as an OFF boot (review F-07), so the next start ends the hold (review SA-06).
 */
export const TRIAL_STORE_UNAVAILABLE = "trial_store_unavailable";
export const trialStoreUnavailableMessage =
  "会話の表示の記録を読み取れないため、中止しました。mycmux を起動し直すまで、この状態が続きます。";

export const TRIAL_STORE_SAVE_FAILED = "trial_store_save_failed";
export const trialStoreSaveFailedMessage = "保存できませんでした。もう一度お試しください。";

/** The previous ledger could not be verified. */
export const TRIAL_STORE_UNCONFIRMED = "trial_store_unconfirmed";
export const trialStoreUnconfirmedMessage =
  "会話の表示の記録を保存できたか確認できません。少し待ってから、もう一度お試しください。直らないときは、書きかけの文をほかの場所に写してから、mycmux を終了して起動し直してください。";

/** The drafts of the conversations could not be shown to be saved before an account switch. */
export const trialAccountDraftsUnconfirmedMessage =
  "会話の入力欄にある下書きを保存できたか確認できませんでした。各ウィンドウの下書きを確認してから切り替えてください。";

/** The conversation is being sent; its draft is saved once the send has started (review F-05). */
export const TRIAL_CONVERSATION_SENDING = "trial_conversation_sending";
export const trialConversationSendingMessage = "送信の途中のため、書きかけの文の保存を待っています。";

/** The confirmation before Codex's children are stopped ended without stopping them (review F-06). */
export const TRIAL_STOP_CONFIRMATION: Readonly<Record<string, string>> = {
  trial_lifecycle_cancelled: "Codex を止めなかったため、中止しました。",
  trial_lifecycle_confirmation_expired: "確認の画面を開いてから時間がたったため、中止しました。もう一度お試しください。",
  trial_lifecycle_changed: "確認の間に会話の表示が変わったため、中止しました。もう一度お試しください。",
};

/** One agent's account is switching; every conversation waits for it (DESIGN-C3 §3.1, R3-010). */
export const TRIAL_ACCOUNT_SWITCHING: Readonly<Record<string, string>> = {
  trial_account_switching_codex: "Codex",
  trial_account_switching_gemini: "Gemini",
  trial_account_switching_grok: "Grok",
  trial_account_switching_claude: "Claude",
};

/** The message for a refusal that carries one of the codes (the backend may wrap it). */
export function trialAccountSwitchingMessage(code: string): string | undefined {
  const key = Object.keys(TRIAL_ACCOUNT_SWITCHING).find((candidate) => code.includes(candidate));
  return key ? `${TRIAL_ACCOUNT_SWITCHING[key]} のアカウントを切り替えています。終わるまで待ってください。` : undefined;
}

/**
 * Codes with which the conversation view holds an account switch: every one is returned before the
 * switch starts, so the sign-in did not change (review F-06).
 */
export const TRIAL_SWITCH_HOLDS: ReadonlySet<string> = new Set([
  ...TRIAL_STOP_UNCONFIRMED_BY_AGENT.keys(), ...TRIAL_STOP_WAITING_BY_AGENT.keys(), TRIAL_ACCOUNT_DRAFTS_UNCONFIRMED,
  TRIAL_LIFECYCLE_BUSY, TRIAL_LIFECYCLE_FAILED, TRIAL_STORE_UNAVAILABLE, TRIAL_STORE_UNCONFIRMED, TRIAL_STORE_SAVE_FAILED,
  ...Object.keys(TRIAL_STOP_CONFIRMATION), ...Object.keys(TRIAL_ACCOUNT_SWITCHING),
]);

/**
 * The automatic switch pauses until the person intervenes. A manual retry may verify
 * the ledger again, but an unconfirmed save at startup can hold it for the whole boot.
 */
export const TRIAL_LASTING_HOLDS: ReadonlySet<string> = new Set([
  ...TRIAL_STOP_UNCONFIRMED_BY_AGENT.keys(), TRIAL_STORE_UNAVAILABLE, TRIAL_STORE_UNCONFIRMED,
]);

/**
 * The words for a hold of the conversation view, wherever it reaches the person: an account switch,
 * an update, a restart (review F-04). Codes are compared whole, except an account switch's, which the
 * backend may wrap.
 */
export function trialHoldMessage(code: unknown): string | undefined {
  if (typeof code !== "string") return undefined;
  const switching = trialAccountSwitchingMessage(code);
  if (switching) return switching;
  if (isTrialStopUnconfirmed(code)) return trialStopUnconfirmedMessageFor(code);
  const waiting = trialStopWaitingMessageFor(code);
  if (waiting) return waiting;
  switch (code) {
  case TRIAL_ACCOUNT_DRAFTS_UNCONFIRMED: return trialAccountDraftsUnconfirmedMessage;
  case TRIAL_LIFECYCLE_BUSY: return trialLifecycleBusyMessage;
  case TRIAL_LIFECYCLE_FAILED: return trialLifecycleFailedMessage;
  case TRIAL_STORE_UNAVAILABLE: return trialStoreUnavailableMessage;
  case TRIAL_STORE_SAVE_FAILED: return trialStoreSaveFailedMessage;
  case TRIAL_STORE_UNCONFIRMED: return trialStoreUnconfirmedMessage;
  default: return TRIAL_STOP_CONFIRMATION[code];
  }
}

/** The reason of a hold as a clause ("…ため"), for a sentence that says itself what was left undone. */
export function trialHoldReason(code: string): string | undefined {
  const stopped = TRIAL_STOP_UNCONFIRMED_BY_AGENT.get(code);
  if (stopped) return `${stopped} の会話が止まったことを確認できないため`;
  const waiting = TRIAL_STOP_WAITING_BY_AGENT.get(code);
  if (waiting) return `${waiting} の会話が応答中・返答待ち・準備中のどれかのため`;
  const switching = Object.keys(TRIAL_ACCOUNT_SWITCHING).find((candidate) => code.includes(candidate));
  if (switching) return `${TRIAL_ACCOUNT_SWITCHING[switching]} のアカウントを切り替えているため`;
  switch (code) {
  case TRIAL_ACCOUNT_DRAFTS_UNCONFIRMED: return "書きかけの文を保存できたか確認できないため";
  case TRIAL_LIFECYCLE_BUSY: return "ほかの更新や終了、タブやウィンドウを閉じる処理が進んでいるため";
  case TRIAL_LIFECYCLE_FAILED: return "会話の表示の処理を始められなかったため";
  case TRIAL_STORE_UNAVAILABLE: return "会話の表示の記録を読み取れないため";
  case TRIAL_STORE_SAVE_FAILED:
  case TRIAL_STORE_UNCONFIRMED: return "会話の表示の記録を保存できなかったため";
  case "trial_lifecycle_cancelled": return "Codex を止めなかったため";
  case "trial_lifecycle_confirmation_expired": return "確認の画面を開いてから時間がたったため";
  case "trial_lifecycle_changed": return "確認の間に会話の表示が変わったため";
  default: return undefined;
  }
}

/** The two agents that speak ACP, and the program each is run by in a terminal (Gemini's is `agy`). */

// Only fixed descriptions reach the screen. Never interpolate process output,
// the reported session id, file names, or the contents of a failed response.
export function trialClaudeError(code: string, agent: "claude" | "claude-codex" = "claude"): string | undefined {
  if (agent === "claude") return claudeError(code);
  // The port's codes are shared. The sign-in and the programs are claude-codex's own.
  switch (code) {
    case "trial_login_required":
    case "trial_claude_resume_login":
      return "claude-codex が接続先の Codex を使えません。端末で claude-codex を開いて返事が返ることを確かめてから、もう一度送ってください。会話と書きかけの文は残っています。";
    case "trial_native_cli_not_open":
    case "trial_agent_missing_claude-codex":
      return "claude-codex を始められません。端末で claude-codex が起動するか確認してください。";
    case "trial_cli_version_unverified": return "Claude Code の版を確認できないため、操作を許可できません。";
    case "trial_claude_update_required": return "この版の Claude Code では、許可の設定を確認できません。Claude Code を更新してください。";
  }
  return claudeError(code.replace(/_claude-codex$/, "_claude"))?.replaceAll("Claude", "claude-codex");
}

function claudeError(code: string): string | undefined {
  switch (code) {
    case "trial_login_required":
    case "trial_login_required_claude": return "Claude へのログインが必要です。端末で claude を開いてログインしてから、もう一度送ってください。";
    case "trial_native_cli_not_open":
    case "trial_agent_missing_claude": return "Claude を見つけられません。端末で claude が起動するか確認してください。";
    case "trial_agent_off_claude": return trialAgentOffMessage("Claude");
    case "trial_agent_unavailable_claude": return "この版では Claude の会話はまだ使えません。";
    case "trial_claude_blocked_on_test_machine":
    case "trial_claude_test_conflict": return "試験用の Claude の起動設定を確認してください。";
    case "trial_claude_resume_not_found": return "Claude がこの会話の記録を見つけられませんでした。会話と書きかけの文は残っています。";
    case "trial_claude_resume_login": return "Claude にログインしていないため、会話を続けられません。端末で claude を開いてログインしてから、もう一度送ってください。会話と書きかけの文は残っています。";
    case "trial_claude_resume_refused": return "Claude が会話の再開を断りました。会話と書きかけの文は残っています。";
    case "trial_claude_session_command": return "別の会話に切り替えるコマンド (/clear など) は、ここでは送れません。新しい会話を始めてください。";
    case "trial_cli_version_unverified": return "Claude の版を確認できないため、操作を許可できません。";
    case "trial_claude_update_required": return "この版の Claude では、許可の設定を確認できません。Claude を更新してください。";
    case "trial_claude_permission_mode": return "Claude の許可の設定を確認できないため、接続を切りました。";
    case "trial_claude_session_mismatch": return "会話の番号が一致しないため、Claude との接続を切りました。";
    case "trial_claude_cwd_mismatch": return "作業フォルダが一致しないため、Claude との接続を切りました。";
    case "trial_claude_invalid_target": return "Claude の会話の番号と作業フォルダを確認できません。";
    case "trial_claude_model_invalid": return "Claude のモデル名を確認してください。";
    case "trial_claude_claim_conflict":
    case "trial_session_owner_unconfirmed": return "別のタブにも同じ会話の記録があるため、Claude を起動しませんでした。";
    case "trial_claude_claim_unavailable": return "端末で開いた会話と区別するための記録を保存できず、Claude を起動しませんでした。";
    case "trial_claude_mcp_config_unavailable": return "起動に使う MCP の設定のファイルを保存できず、Claude を起動しませんでした。";
    case "trial_claude_unconfirmed_permission": return "許可の返答と、実行された操作の記録が一致しないため、Claude との接続を切りました。何が実行されたかを確かめてください。";
    case "trial_claude_invalid_answer": return "この回答は送れません。依頼の内容と選択を確認してください。";
    case "trial_claude_stale_request":
    case "trial_claude_input_pending": return "依頼の状態が変わりました。最新の表示を確認してください。";
    case "trial_claude_pending_request": return "前の依頼への回答が届いたか確認できないため、Claude に送っていません。";
    case "trial_claude_initialize_timeout":
    case "trial_claude_initialization_failed": return "Claude が起動したか確認できませんでした。文は送っていません。";
    case "trial_claude_starting": return "Claude は起動中です。起動が終わってから、もう一度お試しください。";
    case "trial_claude_not_interruptible": return "今はこの応答を中断できません。";
    case "trial_claude_invalid_request":
    case "trial_claude_unsupported_request": return "この表示では依頼の内容を確認できないため、許可できません。";
    case "trial_claude_invalid_frame":
    case "trial_claude_disconnected": return "Claude からの応答を読み取れないため、接続を切りました。";
    case "trial_claude_write_timeout": return "時間切れのため、Claude に送れませんでした。";
    case "trial_claude_delivery_unconfirmed": return "時間切れのため、Claude に届いたか確認できません。もう一度送る前に、会話を確かめてください。";
    case "trial_claude_request_limit":
    case "trial_claude_output_limit": return "Claude から届いた内容が上限を超えました。";
    case "trial_claude_input_limit": return "送信内容が空か、送信できる長さを超えています。";
    case "trial_cancel_unconfirmed": return "Claude の応答が止まったか確認できません。確認できるまで、この会話には送れません。";
    case "trial_conversation_stop_unconfirmed_claude": return "前の Claude が止まったことを確認できないため、この会話はまだ続けられません。";
    case "trial_child_not_spawned": return "Claude を起動できませんでした。";
    case "trial_process_unconfirmed":
    case "trial_connection_unconfirmed": return "Claude との接続を確認できません。会話と書きかけの文は残っています。";
    case "trial_turn_busy": return "Claude が応答中です。終わってから送信してください。";
    case "trial_account_switch_unconfirmed": return "Claude のアカウントの切り替えを確認できません。";
    case "trial_conversation_not_found": return "現在のアカウントでこの会話を開けません。";
    default: return undefined;
  }
}

export type TrialAcpAgent = "gemini" | "grok";
const acpNames: Record<TrialAcpAgent, string> = { gemini: "Gemini", grok: "Grok" };
const acpCommands: Record<TrialAcpAgent, string> = { gemini: "agy", grok: "grok" };

/** The ACP agent a refusal is about: the one the caller names, else the end of the code (`_gemini`), else the name in a child's sentence. */
export function trialAcpAgentOf(agent: string | undefined, code: string): TrialAcpAgent | undefined {
  if (agent === "gemini" || agent === "grok") return agent;
  if (agent) return undefined;
  const suffix = /_(gemini|grok)(?![a-z0-9])/.exec(code)?.[1];
  if (suffix === "gemini" || suffix === "grok") return suffix;
  const named = /^(Gemini|Grok) (?:RPC|does not|rejected)/.exec(code)?.[1];
  return named === "Gemini" ? "gemini" : named === "Grok" ? "grok" : undefined;
}

/** The sentence for a person who is not signed in to the agent: where to sign in, never a URL or a code (D5). */
export function trialAcpLoginMessage(agent: TrialAcpAgent): string {
  return `端末で ${acpCommands[agent]} にログインしてから、もう一度始めてください。`;
}

/** The agent's program was not found when mycmux started. */
export function trialCliMissingMessage(name: string, command: string): string {
  return `${name} を使うためのプログラム (${command}) が見つかりません。PC に入れてから、mycmux を起動し直してください。`;
}
export function trialAcpMissingMessage(agent: TrialAcpAgent): string {
  return trialCliMissingMessage(acpNames[agent], acpCommands[agent]);
}

/** The agent is off in the settings: the name of its field there, and that the choice takes effect at the next start. */
export function trialAgentOffMessage(name: string): string {
  return `設定の「会話の表示で使うエージェント」で ${name} をオンにして、mycmux を起動し直すと使えます。`;
}

/** What a close that could not tell the turn was interrupted says (any scope); the next close does not wait for it. */
export const trialCancelUnconfirmedCloseMessage = "応答が止まったか確認できませんでした。もう一度閉じると、待たずに閉じます。";

/** What the conversation's own notice says when the interrupt of a turn was not confirmed (30 seconds, C3a step 5). */
export function trialCancelUnconfirmedNoticeMessage(agent: string | undefined): string {
  const name = agent === "gemini" || agent === "grok" ? acpNames[agent] : "Codex";
  return `${name} の応答が止まったか確認できません。会話と書きかけの文は残っています。`;
}

/** The sentence when a conversation is busy with another operation; a send during the replay of a saved conversation says so. */
export const trialWriterBusyMessage = "この会話はほかの操作の途中です。少し待ってから、もう一度お試しください。";
export function trialAcpWriterBusyMessage(replaying: boolean): string {
  return replaying ? "前の会話を読み込んでいます。" : trialWriterBusyMessage;
}

/**
 * The words for every refusal a conversation of Gemini or Grok can return, naming the agent (C3a step 6). `undefined` is for
 * a code that names no agent and is the same for all of them (a place, a close, a history, a limit): the caller's own table
 * says it. The child's own five sentences (`message_for` in rpc.rs) are matched whole, in the order below.
 */
export function trialAcpError(code: string, agent: TrialAcpAgent, replaying: boolean): string | undefined {
  const name = acpNames[agent];
  const held = trialHoldMessage(code);
  if (held) return held;
  if (code.includes("outcome unknown. Use Close before reopening")) return `${name} の操作が済んだかは分かりません。閉じてから開き直してください。`;
  if (code.includes("RPC acknowledgement timed out; outcome unknown")) {
    return `${name} の応答を確認できませんでした。操作が済んだかは分かりません。会話と書きかけの文は残っています。`;
  }
  if (code.includes("does not support this operation")) return `${name} はこの操作に対応していません。`;
  if (/rejected the operation \(RPC -?\d+\)/.test(code)) {
    return `${name} が操作を断りました。会話と書きかけの文は残っています。少し待ってから、もう一度お試しください。`;
  }
  if (code.includes("trial_login_required")) return trialAcpLoginMessage(agent);
  if (code.includes("trial_agent_missing")) return trialAcpMissingMessage(agent);
  if (code.includes("trial_agent_unavailable")) return `この版では ${name} の会話はまだ使えません。`;
  if (code.includes("trial_agent_off")) return trialAgentOffMessage(name);
  if (code.includes("trial_gemini_blocked_on_test_machine")) return "テスト機では本物の Gemini を使いません。";
  if (code.includes("trial_agent_unsupported")) return `この操作は ${name} の会話では使えません。`;
  if (code.includes("trial_acp_work_folder_unavailable")) return "作業フォルダを開けません。フォルダを確認してから続けてください。";
  if (code.includes("trial_child_already_running")) return `${name} の準備が重なりました。少し待ってから、もう一度お試しください。`;
  if (code.includes("trial_child_not_spawned")) return `${name} を起動できませんでした。会話と書きかけの文は残っています。`;
  if (code.includes("trial_connection_unconfirmed") || code.includes("trial_process_unconfirmed")) {
    return `${name} との接続を確認できません。会話と書きかけの文は残っています。`;
  }
  if (code.includes("trial_account_switch_unconfirmed")) {
    return `${name} のアカウントの切り替えを確認できないため、新しい会話はまだ始められません。会話と書きかけの文は残っています。`;
  }
  if (code.includes("trial_writer_busy")) return trialAcpWriterBusyMessage(replaying);
  if (code.includes("trial_steer_unavailable")) return "応答の途中なので送れません。終わってから送ってください。";
  if (code.includes("trial_answer_unavailable")) return "この依頼には、もう応答できません。表示を確かめてください。";
  if (code.includes("trial_conversation_not_found")) return "会話が見つかりません。表示を確認してから操作してください。";
  if (code.includes("trial_start_invalid") || code.includes("trial_start_operation_changed")) return "始める操作が変わりました。もう一度始めてください。";
  if (code.includes("trial_store_capacity") || code.includes("trial_early_notices_capacity")) {
    return `${name} の会話の記録が上限に達しました。会話と書きかけの文は残っています。ほかの会話を閉じてから、もう一度お試しください。`;
  }
  if (code.includes("trial_session_owner_unconfirmed") || code.includes("trial_session_reply_invalid")
    || code.includes("trial_turn_unconfirmed") || code.includes("trial_lifecycle_failed")) {
    return `${name} の操作結果を確認できませんでした。会話と書きかけの文は残っています。`;
  }
  return undefined;
}

/** The sentence for a refusal of an ACP conversation that nothing above names. */
export function trialAcpDefaultMessage(agent: TrialAcpAgent): string {
  return `${acpNames[agent]} の操作結果を確認できませんでした。会話と書きかけの文は残っています。`;
}
