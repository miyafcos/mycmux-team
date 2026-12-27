import { agentHooksStatus } from "./agentHooksApi";
import { useToastStore } from "../stores/toastStore";

export const CODEX_OWNER_UNKNOWN_NOTICE =
  "Codex の連携が働いていないため、mycmux は動いている Codex の会話を見分けられません。同じ会話を 2 か所で開いていないか確かめてください。設定の「アカウント・使用量」の「使うサービス」で直せます。";

/** A Codex conversation is only known to be open somewhere once its hook reports it. */
export async function warnIfCodexOwnerUnknown(): Promise<void> {
  try {
    const codex = (await agentHooksStatus()).providers.find((entry) => entry.provider === "codex");
    if (!codex || codex.state === "installed") return;
    useToastStore.getState().pushToast(CODEX_OWNER_UNKNOWN_NOTICE, "warning", undefined, undefined, 20_000);
  } catch {
    // An unreadable status is no reason to hold up opening the conversation.
  }
}
