import { invoke } from "@tauri-apps/api/core";
import type { PaneVolatileMetadata } from "../stores/paneMetadataStore";
import { normalizeDisplayAgentKind } from "./agentDisplayKind";

/**
 * Gemini (agy) accounts. agy keeps its login in one Windows credential;
 * mycmux saves a copy per account and writes a saved copy back to switch.
 * Gemini is not one of the CLI account providers: it has no isolated login,
 * no per-tab account and never switches automatically.
 */
export interface GeminiProfile {
  id: string;
  label: string;
  email: string;
  identity_key: string;
  captured_at: string;
  last_switched_at: string | null;
}

export interface GeminiLive {
  present: boolean;
  email: string | null;
  matched_profile_id: string | null;
  error: string | null;
}

export interface GeminiAccounts {
  profiles: GeminiProfile[];
  live: GeminiLive;
  supported: boolean;
}

export interface GeminiSwitchResult {
  profile: GeminiProfile;
  backup_dir: string;
}

export const GEMINI_ADD_ACCOUNT =
  "Gemini のアカウントを足すときは、「ログイン」で開く agy で、足したいアカウントにログインし直してください。ログインし直したアカウントはここに自動で登録され、前のアカウントへは「切り替え」で戻れます";

const MESSAGES: Record<string, string> = {
  "cli_account.error.gemini_unsupported":
    "アカウントの切り替えは Windows だけで使えます",
  "cli_account.error.gemini_trial":
    "試用版ではアカウントを切り替えられません",
  "cli_account.error.gemini_credential_unreadable":
    "原因: agy のログイン情報を読み取れませんでした。次にすること: agy でログイン状態を確かめてください。",
  "cli_account.error.gemini_switch_rolled_back":
    "原因: 切り替え先のログインを書き込めませんでした。agy のログインは切り替える前のアカウントに戻してあります。次にすること: もう一度お試しください。",
  "cli_account.error.gemini_remove_active":
    "原因: いま agy でログインしているアカウントは削除できません。次にすること: 別のアカウントへ切り替えてから削除してください。",
  "cli_account.error.gemini_credential_extras":
    "原因: agy のログイン情報に mycmux が保存できない項目が付いています。次にすること: この PC では Gemini の切り替えを使わないでください。",
  "cli_account.error.gemini_identity_invalid":
    "原因: agy のログインが Google アカウントのログインではないか、途中までしか保存されていません。次にすること: agy でログインし直してください。",
};

export function geminiAccountMessage(code: unknown, fallback: (value: unknown) => string): string {
  const raw = code instanceof Error ? code.message : typeof code === "string" ? code : "";
  return MESSAGES[raw] ?? fallback(code);
}

/** Tabs running agy, however it was started. Only a tab whose process has not
 * been observed counts by its launch target. agy outside mycmux is unseen. */
export function countAgyTabs(
  workspaces: readonly { panes: readonly { tabs: readonly { sessionId: string; launchEnv?: Record<string, string> }[] }[] }[],
  observed: Record<string, Pick<PaneVolatileMetadata, "liveAgentKind" | "liveAgentObservationKnown">>,
): number {
  return workspaces.reduce((total, workspace) => total + workspace.panes.reduce(
    (sum, pane) => sum + pane.tabs.filter(tab => {
      const live = observed[tab.sessionId];
      return live?.liveAgentObservationKnown
        ? normalizeDisplayAgentKind(live.liveAgentKind) === "antigravity"
        : ["agy", "agy-resume"].includes(tab.launchEnv?.MYCMUX_LAUNCH_TARGET ?? "");
    }).length, 0), 0);
}

export function geminiSwitchWarningText(agyTabs: number, targetLabel: string): string {
  const running = agyTabs > 0
    ? `Gemini (agy) のタブが ${agyTabs} 件開いています。開いている agy は前のアカウントのまま動き、あとで前のアカウントのログインを書き戻すことがあります。`
    : "mycmux 内で開いている Gemini (agy) のタブは見つかりませんでした。";
  return (
    `「${targetLabel}」へ切り替えます。切り替え前のログインは自動でバックアップされ、新しく起動する agy から反映されます。\n` +
    `${running}\n` +
    "mycmux の外で動いている agy は検知できません。\n" +
    "切り替えを続行しますか？"
  );
}

function normalize(value: unknown): GeminiAccounts {
  const empty: GeminiAccounts = {
    profiles: [], live: { present: false, email: null, matched_profile_id: null, error: null }, supported: false,
  };
  if (!value || typeof value !== "object") return empty;
  const accounts = value as Partial<GeminiAccounts>;
  return {
    profiles: Array.isArray(accounts.profiles) ? accounts.profiles : [],
    live: accounts.live ?? empty.live,
    supported: accounts.supported === true,
  };
}

export function checkGeminiLogin(): Promise<void> {
  return invoke<void>("check_gemini_login");
}

export async function listGeminiAccounts(): Promise<GeminiAccounts> {
  return normalize(await invoke<GeminiAccounts>("list_gemini_accounts"));
}

export async function switchGeminiAccount(profileId: string): Promise<GeminiSwitchResult> {
  return invoke<GeminiSwitchResult>("switch_gemini_account", { profileId });
}

export async function renameGeminiAccount(profileId: string, label: string): Promise<GeminiProfile> {
  return invoke<GeminiProfile>("rename_gemini_account", { profileId, label });
}

export async function removeGeminiAccount(profileId: string): Promise<void> {
  return invoke<void>("remove_gemini_account", { profileId });
}
