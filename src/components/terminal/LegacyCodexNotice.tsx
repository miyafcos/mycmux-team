import { useState } from "react";
import type { LegacyCodex } from "../../lib/agentWireProduct";
import { trialError } from "../../stores/trialConversationStore";

function resumeCommand({ home, threadId }: LegacyCodex) {
  if (typeof home !== "string" || !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(home) || /[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(home)) return;
  if (typeof threadId !== "string" || threadId.length !== 36 ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(threadId) || threadId === "00000000-0000-0000-0000-000000000000") return;

  const resume = "codex resume " + threadId;
  if (/^Win/i.test(navigator.platform)) {
    // PowerShell treats typographic single quotes as string delimiters too. Preserve their exact code points.
    const ps = home.replaceAll("'", "''").replace(/[\u2018-\u201b]/g, quote => "' + [char]" + quote.charCodeAt(0) + " + '");
    return "& { $previous = $env:CODEX_HOME; try { $env:CODEX_HOME = '" + ps + "'; " + resume
      + " } finally { $env:CODEX_HOME = $previous } }";
  }
  return "CODEX_HOME='" + home.replaceAll("'", "'\\''") + "' " + resume;
}

export function LegacyCodexNotice({ legacy }: { legacy: LegacyCodex }) {
  const [message, setMessage] = useState<string>();
  const command = resumeCommand(legacy);
  async function copy() {
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setMessage("コマンドをコピーしました。");
    } catch {
      setMessage("コマンドをコピーできませんでした。");
    }
  }
  return <div className="trial-conversation__status">
    <span>{trialError("trial_legacy_codex")}</span>
    {command && <>
      <span>端末で続けるには、コマンドをコピーして端末に貼り付けてください。</span>
      <button type="button" onClick={() => void copy()}>コマンドをコピー</button>
      <span role="status">{message}</span>
    </>}
  </div>;
}
