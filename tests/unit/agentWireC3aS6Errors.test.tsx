// @vitest-environment jsdom
// C3a step 6: the words of a refusal for Gemini and Grok, and the ones of Codex that must not change (3a: new behaviour, 3b: what must stay).
// Except for the sentences reworded in 0.91.4, the Codex table is what `trialError` of the base of this step (3cfec909) said, read from git by local-c3a-s6/gen_errors_test.py.

import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { trialError, trialWindowCloseError, closeTrialConversation, submitTrialDraft, useTrialConversationStore } from "../../src/stores/trialConversationStore";
import type { TrialAgent } from "../../src/lib/agentWireProduct";
import { confirm as appConfirm } from "../../src/lib/appConfirmation";
import { acpStatus, bootOf, cleanup, mountConversation, native, projectionOf, resetStore } from "./agentWireC3aS6Fixtures";

vi.mock("@tauri-apps/api/core", async original => ({ ...(await original<object>()), invoke: vi.fn(), isTauri: () => false }));
vi.mock("@tauri-apps/api/event", async original => ({ ...(await original<object>()), listen: vi.fn() }));
vi.mock("../../src/lib/appConfirmation", () => ({ confirm: vi.fn(async () => true) }));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
afterEach(cleanup);

const ACP = ["gemini", "grok"] as const;
const NAMES = { gemini: "Gemini", grok: "Grok" } as const;
const COMMANDS = { gemini: "agy", grok: "grok" } as const;

// What Codex's words were before this step (every branch of `trialError` that names Codex or is shared), by the code Rust says.
const BASE_CODEX: [string, string][] = [
 [
  "trial_native_cli_not_open",
  "この環境では、会話の表示から Codex をまだ起動できません。"
 ],
 [
  "trial_native_cli_not_open_sample",
  "この環境では、会話の表示から Codex をまだ起動できません。"
 ],
 [
  "trial_cwd_unavailable",
  "作業フォルダを開けません。フォルダを確認してから続けてください。"
 ],
 [
  "trial_cwd_unavailable_sample",
  "作業フォルダを開けません。フォルダを確認してから続けてください。"
 ],
 [
  "trial_cli_version_unverified",
  "この版の Codex では、操作を許可できるか確認できません。"
 ],
 [
  "trial_cli_version_unverified_sample",
  "この版の Codex では、操作を許可できるか確認できません。"
 ],
 [
  "trial_answer_pending",
  "先に承認の依頼や質問に応答してください。"
 ],
 [
  "trial_answer_pending_sample",
  "先に承認の依頼や質問に応答してください。"
 ],
 [
  "trial_history_boundary_changed",
  "保存された履歴の範囲が変わりました。先頭から読み直してください。"
 ],
 [
  "trial_history_boundary_changed_sample",
  "保存された履歴の範囲が変わりました。先頭から読み直してください。"
 ],
 [
  "trial_history",
  "会話の履歴を確認できませんでした。"
 ],
 [
  "trial_history_sample",
  "会話の履歴を確認できませんでした。"
 ],
 [
  "trial_close_targets_changed",
  "閉じる間に、閉じるタブが変わりました。残ったタブを確かめてから、もう一度閉じてください。"
 ],
 [
  "trial_close_targets_changed_sample",
  "閉じる間に、閉じるタブが変わりました。残ったタブを確かめてから、もう一度閉じてください。"
 ],
 [
  "trial_close_confirmation_expired",
  "確認の画面を開いてから時間がたちました。もう一度閉じてください。"
 ],
 [
  "trial_close_confirmation_expired_sample",
  "確認の画面を開いてから時間がたちました。もう一度閉じてください。"
 ],
 [
  "trial_close_lost",
  "前の閉じる処理を続けられなくなりました。会話の状態を確かめてから、もう一度閉じてください。"
 ],
 [
  "trial_close_lost_sample",
  "前の閉じる処理を続けられなくなりました。会話の状態を確かめてから、もう一度閉じてください。"
 ],
 [
  "trial_close_changed",
  "閉じる準備の間に、このウィンドウのタブが変わりました。少し待ってから、もう一度閉じてください。"
 ],
 [
  "trial_close_changed_sample",
  "閉じる準備の間に、このウィンドウのタブが変わりました。少し待ってから、もう一度閉じてください。"
 ],
 [
  "trial_close",
  "タブの停止を確認できません。会話の状態を確認してから閉じてください。"
 ],
 [
  "trial_close_sample",
  "タブの停止を確認できません。会話の状態を確認してから閉じてください。"
 ],
 [
  "trial_place",
  "タブの表示場所が変わりました。表示を確認してから操作してください。"
 ],
 [
  "trial_place_sample",
  "タブの表示場所が変わりました。表示を確認してから操作してください。"
 ],
 [
  "trial_document",
  "タブの表示場所が変わりました。表示を確認してから操作してください。"
 ],
 [
  "trial_document_sample",
  "タブの表示場所が変わりました。表示を確認してから操作してください。"
 ],
 [
  "trial_conversation_reference",
  "タブの表示場所が変わりました。表示を確認してから操作してください。"
 ],
 [
  "trial_conversation_reference_sample",
  "タブの表示場所が変わりました。表示を確認してから操作してください。"
 ],
 [
  "trial_legacy_codex",
  "前の版の mycmux で始めた会話なので、ここでは続けられません。"
 ],
 [
  "trial_login_required",
  "Codex にログインしていません。端末で codex を開いてログインしてから、もう一度試してください。"
 ],
 [
  "trial_account_unverified",
  "Codex のログインの状態を確認できませんでした。端末で codex を開いて、ログインを確かめてください。書きかけの文は残っています。"
 ],
 [
  "trial_recovery_held_start",
  "前の Codex が止まったか確認できないため、新しい会話を始められません。PC を再起動してから、mycmux を開いてください。書きかけの文は残っています。"
 ],
 [
  "trial_recovery_held_start_sample",
  "前の Codex が止まったか確認できないため、新しい会話を始められません。PC を再起動してから、mycmux を開いてください。書きかけの文は残っています。"
 ],
 [
  "trial_recovery_held",
  "前の Codex がまだ動いています。「会話を続ける」か「送信」を押すと、前の Codex を止めて続けます。"
 ],
 [
  "trial_recovery_held_sample",
  "前の Codex がまだ動いています。「会話を続ける」か「送信」を押すと、前の Codex を止めて続けます。"
 ],
 [
  "trial_process",
  "前の Codex が止まったか確認できません。会話と書きかけの文は残っています。"
 ],
 [
  "trial_process_sample",
  "前の Codex が止まったか確認できません。会話と書きかけの文は残っています。"
 ],
 [
  "trial_recovery",
  "前の Codex が止まったか確認できません。会話と書きかけの文は残っています。"
 ],
 [
  "trial_recovery_sample",
  "前の Codex が止まったか確認できません。会話と書きかけの文は残っています。"
 ],
 [
  "trial_connection",
  "前の Codex が止まったか確認できません。会話と書きかけの文は残っています。"
 ],
 [
  "trial_connection_sample",
  "前の Codex が止まったか確認できません。会話と書きかけの文は残っています。"
 ]
];
const CODEX_DEFAULT = "Codex の操作結果を確認できませんでした。会話と書きかけの文は残っています。";

// Every code Rust can return on a path of Gemini or Grok, but `trial_lifecycle_cancelled`, which only the stop of Codex's shared children returns (`shared_stop.rs`) (the ones of `direct.rs`, `direct/acp.rs`, `acp_child.rs`, `acp_port.rs`, `close.rs`, `mod.rs`, `ipc.rs` and `store.rs`).
const ACP_CODES = [
  "trial_account_drafts_unconfirmed", "trial_account_switch_unconfirmed", "trial_account_switching_gemini",
  "trial_account_switching_grok", "trial_acp_work_folder_unavailable", "trial_agent_missing_gemini",
  "trial_agent_missing_grok", "trial_agent_off_gemini", "trial_agent_off_grok", "trial_agent_unavailable_gemini", "trial_agent_unavailable_grok",
  "trial_agent_unsupported", "trial_answer_changed", "trial_answer_pending", "trial_answer_unavailable", "trial_cancel_unconfirmed",
  "trial_child_already_running", "trial_child_env_refused", "trial_child_not_spawned", "trial_cli_not_found", "trial_cli_path_unavailable",
  "trial_cli_version_unverified", "trial_close_busy", "trial_close_capacity", "trial_close_changed", "trial_close_confirmation_expired",
  "trial_close_conversation_busy", "trial_close_recovery_capacity", "trial_close_requires_confirmation", "trial_close_targets_changed",
  "trial_close_unconfirmed", "trial_closed_tab_changed", "trial_connection_unconfirmed", "trial_conversation_active",
  "trial_conversation_limit_acp:3", "trial_conversation_not_found", "trial_conversation_reference_stale", "trial_conversation_sending",
  "trial_conversation_stop_unconfirmed_gemini", "trial_conversation_stop_unconfirmed_grok", "trial_conversation_stop_unconfirmed_other",
  "trial_conversation_stop_waiting_gemini", "trial_conversation_stop_waiting_grok", "trial_cwd_unavailable", "trial_disabled",
  "trial_document_changed", "trial_document_proof_required", "trial_document_unconfirmed", "trial_early_frames_capacity",
  "trial_early_notices_capacity", "trial_gemini_blocked_on_test_machine", "trial_history_boundary_changed", "trial_history_capacity",
  "trial_history_lease_stale", "trial_history_unavailable", "trial_history_unconfirmed", "trial_input_invalid",
  "trial_lifecycle_busy", "trial_lifecycle_changed", "trial_lifecycle_confirmation_expired",
  "trial_lifecycle_failed", "trial_login_required", "trial_login_required_gemini", "trial_login_required_grok", "trial_memory_short:500",
  "trial_native_cli_not_open", "trial_operation_blocked", "trial_operation_invalid", "trial_place_unconfirmed", "trial_placement_changed",
  "trial_placement_unconfirmed", "trial_process_unconfirmed", "trial_recovery_held", "trial_recovery_held_start", "trial_recovery_required",
  "trial_session_owner_unconfirmed", "trial_session_reply_invalid", "trial_start_invalid", "trial_start_operation_changed",
  "trial_steer_unavailable", "trial_store_capacity", "trial_store_slot_invalid", "trial_store_unavailable", "trial_store_unconfirmed",
  "trial_turn_reply_invalid", "trial_turn_unconfirmed", "trial_unload_unconfirmed", "trial_window_adoption_pending",
  "trial_window_close_unconfirmed", "trial_writer_busy", "trial_writers_full:4",
];

// 3a
it.each(ACP)("C3a step 6 no refusal a %s conversation can get says Codex, and none says nothing", agent => {
  const said = ACP_CODES.map(code => [code, trialError(new Error(code), agent)] as const);
  for (const [code, words] of said) {
    expect(words, code).not.toContain("Codex");
    expect(words.length, code).toBeGreaterThan(0);
  }
  // The refusals that name an agent name this one.
  expect(trialError("trial_child_not_spawned", agent)).toBe(`${NAMES[agent]} を起動できませんでした。会話と書きかけの文は残っています。`);
  expect(trialError("trial_process_unconfirmed", agent)).toContain(NAMES[agent]);
});

// 3a
it.each(ACP)("C3a step 6 a refusal that ends with %s is said for that agent when the caller does not know it", agent => {
  expect(trialError(`trial_login_required_${agent}`)).toBe(`端末で ${COMMANDS[agent]} にログインしてから、もう一度始めてください。`);
  expect(trialError(`trial_agent_missing_${agent}`)).toBe(`${NAMES[agent]} を使うためのプログラム (${COMMANDS[agent]}) が見つかりません。PC に入れてから、mycmux を起動し直してください。`);
  expect(trialError(`trial_agent_off_${agent}`)).toBe(`設定の「会話の表示で使うエージェント」で ${NAMES[agent]} をオンにして、mycmux を起動し直すと使えます。`);
  expect(trialError(`trial_agent_unavailable_${agent}`)).toBe(`この版では ${NAMES[agent]} の会話はまだ使えません。`);
  expect(trialError("trial_gemini_blocked_on_test_machine", "gemini")).toBe("テスト機では本物の Gemini を使いません。");
  // The sign-in sentence of both: no URL and no code.
  expect(trialError(`trial_login_required_${agent}`)).not.toMatch(/https?:|コード/);
});

// 3a
it.each(ACP)("C3a step 6 the five sentences of a %s child, said in the agent's name, with or without the caller knowing it", agent => {
  const name = NAMES[agent];
  const cases: [string, string][] = [
    [`${name} RPC acknowledgement timed out; outcome unknown`, `${name} の応答を確認できませんでした。操作が済んだかは分かりません。会話と書きかけの文は残っています。`],
    ["session/prompt failed; outcome unknown. Use Close before reopening.", `${name} の操作が済んだかは分かりません。閉じてから開き直してください。`],
    [`${name} does not support this operation`, `${name} はこの操作に対応していません。`],
    [`${name} rejected the operation (RPC -32000)`, `${name} が操作を断りました。会話と書きかけの文は残っています。少し待ってから、もう一度お試しください。`],
    ["trial_login_required", `端末で ${COMMANDS[agent]} にログインしてから、もう一度始めてください。`],
  ];
  for (const [code, words] of cases) {
    expect(trialError(code, agent), code).toBe(words);
    expect(words).not.toContain("Codex");
    // A caller with no agent still finds it, when the sentence says the name (the sign-in one and the "Use Close" one have none).
    if (code.startsWith(name)) expect(trialError(new Error(code)), code).toBe(words);
  }
});

// 3b
it("C3a step 6 the sign-in code with no agent's name stays Codex's guidance, and the Codex words of the sentences stay too", () => {
  const guidance = trialError("trial_login_required");
  expect(guidance).toBe("Codex にログインしていません。端末で codex を開いてログインしてから、もう一度試してください。");
  expect(trialError("trial_login_required", "codex")).toBe(guidance);
  expect(trialError("Codex RPC acknowledgement timed out; outcome unknown")).toBe(CODEX_DEFAULT);
});

// 3a
it.each(ACP)("C3a step 6 a busy %s conversation says it is reading its saved turns only when it is, and other busy words otherwise", agent => {
  expect(trialError("trial_writer_busy", agent, true)).toBe("前の会話を読み込んでいます。");
  expect(trialError("trial_writer_busy", agent, false)).toBe("この会話はほかの操作の途中です。少し待ってから、もう一度お試しください。");
  expect(trialError("trial_writer_busy", agent)).toBe("この会話はほかの操作の途中です。少し待ってから、もう一度お試しください。");
});

// 3b
it("a busy Codex conversation says it is busy, replaying or not", () => {
  expect(trialError("trial_writer_busy")).toBe("この会話はほかの操作の途中です。少し待ってから、もう一度お試しください。");
  expect(trialError("trial_writer_busy", "codex", true)).toBe("この会話はほかの操作の途中です。少し待ってから、もう一度お試しください。");
});

it("tells a Codex refusal that has a remedy with the remedy", () => {
  for (const agent of [undefined, "codex"] as const) {
    expect(trialError("trial_store_unconfirmed", agent)).toBe("会話の表示の記録を保存できませんでした。書きかけの文があれば、ほかの場所に写してから、mycmux を起動し直してください。");
    expect(trialError("trial_store_unavailable", agent)).toBe("会話の表示の記録を読み取れません。mycmux を起動し直してください。");
    expect(trialError("trial_cli_not_found", agent)).toBe("Codex を見つけられません。端末で codex が起動するか確認してください。");
    expect(trialError("trial_cli_path_unavailable", agent)).toBe("Codex を見つけられません。端末で codex が起動するか確認してください。");
  }
  // A conversation of Claude is not told to look for the codex command.
  expect(trialError("trial_cli_not_found", "claude")).not.toContain("codex");
});

it("a window that stayed open never says one agent's operation for a reason that has no words", () => {
  expect(trialWindowCloseError(new Error("window destroy refused"))).toBe("ウィンドウを閉じられませんでした。少し待ってから、もう一度閉じてください。");
  expect(trialWindowCloseError(new Error("trial_close_changed")))
    .toBe("ウィンドウを閉じられませんでした。閉じる準備の間に、このウィンドウのタブが変わりました。少し待ってから、もう一度閉じてください。");
});

/** A send that the child refuses: what the entry of the conversation says after the screen read the conversation again. */
async function busySend(agent: TrialAgent | undefined, replaying: boolean) {
  const tab = projectionOf(agent);
  const mounted = await mountConversation(tab, () => acpStatus(tab.tabId, { draft: "続きを書いて", replaying }),
    { extra: request => { if (request.name === "agent_wire_send") throw new Error("trial_writer_busy"); return undefined; } });
  await act(async () => { await submitTrialDraft(tab.tabId); });
  const error = useTrialConversationStore.getState().entries[tab.tabId]?.error;
  await mounted.unmount();
  return error;
}

// 3a
it.each(ACP)("C3a step 6 a send of a %s conversation that found it busy says so by what the status reads about the replay", async agent => {
  expect(await busySend(agent, true)).toBe("前の会話を読み込んでいます。");
  resetStore();
  expect(await busySend(agent, false)).toBe("この会話はほかの操作の途中です。少し待ってから、もう一度お試しください。");
});

// 3b
it("a send of a Codex conversation that found it busy says so", async () => {
  expect(await busySend(undefined, false)).toBe("この会話はほかの操作の途中です。少し待ってから、もう一度お試しください。");
});

// 3b
it("C3a step 6 every Codex refusal matches the table, for a caller with no agent and for one that says Codex", () => {
  expect(BASE_CODEX.length).toBeGreaterThan(30);
  for (const [code, words] of BASE_CODEX) {
    expect(trialError(new Error(code)), code).toBe(words);
    expect(trialError(new Error(code), "codex"), code).toBe(words);
  }
  expect(trialError("trial_memory_short:500")).toBe("空きメモリが足りません (あと約 500 MB 要ります)。ほかの会話やアプリを閉じてから、もう一度お試しください。");
  expect(trialError("trial_writers_full:4")).toBe("同時に開ける会話は 4 件までです。ほかの会話を閉じてから、もう一度お試しください。");
  expect(trialError("something nobody knows")).toBe(CODEX_DEFAULT);
  expect(trialError("something nobody knows", "codex")).toBe(CODEX_DEFAULT);
});

// 3a
it.each(ACP)("C3a step 6 the %s refusal nobody names says the agent's default and keeps its draft words", agent => {
  expect(trialError("something nobody knows", agent)).toBe(`${NAMES[agent]} の操作結果を確認できませんでした。会話と書きかけの文は残っています。`);
});

// ---- a close that could not tell the turn was interrupted ----------------------------------------------------------

const CLOSE_WORDS = "応答が止まったか確認できませんでした。もう一度閉じると、待たずに閉じます。";

// 3a
it("C3a step 6 a close whose interrupt was not confirmed says so for a tab, a window or a place, whoever asks", () => {
  for (const agent of [undefined, "gemini", "grok"] as const) {
    expect(trialError("trial_cancel_unconfirmed", agent)).toBe(CLOSE_WORDS);
    expect(trialError(new Error("trial_cancel_unconfirmed"), agent)).toBe(CLOSE_WORDS);
  }
  // The word Codex is not in them: the words are the ones of the table, not of a default.
  expect(CLOSE_WORDS).not.toContain("Codex");
});

// 3b
it("C3a step 6 a Codex tab that is told this code by a path it never takes says its default", () => {
  expect(trialError("trial_cancel_unconfirmed", "codex")).toBe(CODEX_DEFAULT);
});

// 3a
it.each(ACP)("C3a step 6 closing a %s tab whose interrupt was not confirmed shows the close words in the tab, and the notice of the conversation says it another way", async agent => {
  const tab = projectionOf(agent);
  window.__MYCMUX_AGENT_WIRE_BOOT__ = bootOf();
  window.__MYCMUX_AGENT_WIRE_DOCUMENT__ = "fixture-proof";
  native.invoke.mockImplementation((async (name: string, args: { request: { action: string } }) => {
    if (args?.request?.action === "placement") return { generation: "boot", revision: "1", tabs: [tab] };
    if (args?.request?.action === "closedTab") return null;
    if (name === "agent_wire_status") return undefined;
    throw new Error("trial_cancel_unconfirmed");
  }) as never);
  vi.mocked(appConfirm).mockClear();
  await act(async () => { await closeTrialConversation(tab); });
  expect(useTrialConversationStore.getState().entries[tab.tabId]?.error).toBe(CLOSE_WORDS);
});
