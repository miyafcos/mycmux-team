import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  agentHooksSet, agentHooksStatus,
  type AgentHooksStatus, type HookProvider,
} from "../../../lib/agentHooksApi";
import { AGENT_DISPLAY_NAMES } from "../../../lib/agentDisplayKind";
import { SettingSwitch } from "../SettingControls";

const copy = {
  title: "エージェント連携",
  codexTrustHelp: [
    "Codex の入力欄に /hooks と入力し、",
    "mycmux に状態を知らせる設定を確認して",
    "許可してください。",
    "許可したら Codex のタブを開き直してください。",
  ],
  grokTrustHelp: "Grok のタブに出る、フォルダを信頼するかの確認に答えるまで、状態は出ません",
  agents: { claude: AGENT_DISPLAY_NAMES.claude, codex: AGENT_DISPLAY_NAMES.codex, grok: AGENT_DISPLAY_NAMES.grok },
  unavailable: "使えません",
  trial: "試用版では変えられません",
  reasons: {
    duplicate: "状態を知らせる設定が重なっています",
    missing: "状態を知らせる設定が足りません",
    "helper-path": "状態を知らせる設定のつなぎ先が違います",
    untrusted: "Codex で状態を知らせる設定をまだ許可していません",
    "unknown-shape": "設定ファイルの形式が分からず、状態を知らせる設定を変えていません",
  },
  buttons: { enable: "入れる", repair: "直す", busy: "変更中…", loading: "確認中…", retry: "再確認" },
  confirmDisable: (agent: string) => [
    `${agent} の設定ファイルから、`,
    "mycmux に状態を知らせる設定を外します。",
    "ほかの設定はそのまま残ります。",
  ],
  execute: "外す", cancel: "やめる",
  error: "変更できませんでした。再確認してからもう一度お試しください。",
  statusError: "状態を確認できませんでした。「再確認」を押してください。",
};
// Keep each phrase together when the status column can fit it.
function phrases(parts: string[]) {
  return parts.map(part => <span key={part} style={{ display: "inline-block", maxWidth: "100%" }}>{part}</span>);
}

export function AgentIntegrationsSection({ children, footer }: {
  children: (control: (target: string) => ReactNode) => ReactNode;
  footer?: ReactNode;
}) {
  const [status, setStatus] = useState<AgentHooksStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<HookProvider | null>(null);
  const [trial, setTrial] = useState(false);
  const running = useRef(false);
  const mounted = useRef(false);
  const refresh = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      const next = await agentHooksStatus();
      if (mounted.current) { setStatus(next); setError(""); }
    } catch {
      if (mounted.current) setError(copy.statusError);
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  useEffect(() => {
    mounted.current = true;
    void refresh();
    void (async () => {
      try {
        const profile = await invoke<string | null>("get_test_profile");
        if (mounted.current) setTrial(typeof profile === "string");
      } catch { /* The refusal from agentHooksSet still tells a trial apart. */ }
    })();
    return () => { mounted.current = false; };
  }, []);
  const run = async (provider: HookProvider, enabled: boolean) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setConfirm(null);
    setError("");
    try {
      const next = await agentHooksSet(provider, enabled);
      if (mounted.current) setStatus(next);
    } catch (error) {
      const message = error instanceof Error ? error.message : error;
      if (message === copy.trial) {
        if (mounted.current) setError(message);
        return;
      }
      if (mounted.current) setError(copy.error);
      try {
        const next = await agentHooksStatus();
        if (mounted.current) setStatus(next);
      } catch { /* Keep the action error visible if the refresh also fails. */ }
    } finally {
      running.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const locked = busy || confirm !== null;
  const control = (target: string) => {
    if (target === "claude-codex") return "Claude Code と同じ";
    if (target === "agy") return "いつも出る";
    const entry = status?.providers?.find(item => item.provider === target);
    if (!entry) return "—";
    // A trial runs on the everyday app's hooks, which this check would call misplaced.
    if (trial) return copy.trial;
    const name = copy.agents[entry.provider];
    const prompt = copy.confirmDisable(name);
    const reason = entry.state === "needs-repair" ? entry.reason : null;
    return (
      <div role="group" aria-label={name} style={{
        display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6,
      }}>
        <SettingSwitch label={`${name} のタブに状態を出す`} checked={entry.enabled} disabled={locked}
          onChange={enabled => enabled ? void run(entry.provider, true) : setConfirm(entry.provider)} />
        {entry.state === "unavailable" && <span>{copy.unavailable}</span>}
        {reason && <span>{copy.reasons[reason]}</span>}
        {entry.provider === "codex" && reason === "untrusted" && <span>{phrases(copy.codexTrustHelp)}</span>}
        {entry.provider === "grok" && entry.enabled && <span>{copy.grokTrustHelp}</span>}
        {((reason && reason !== "untrusted") || (entry.state === "unavailable" && entry.enabled)) && (
          <button type="button" className="cmux-set-opener" disabled={locked} onClick={() => void run(entry.provider, true)}>
            {reason ? copy.buttons.repair : copy.buttons.enable}
          </button>
        )}
        {entry.file && <span role="alert">{entry.file} の連携が残っているかを確かめられません。ファイルを直して「再確認」を押してください。</span>}
        {confirm === entry.provider && <div role="group" aria-label={prompt.join("")}>
          <div>{phrases(prompt)}</div>
          <button type="button" className="cmux-set-opener" disabled={busy} onClick={() => void run(entry.provider, false)}>{copy.execute}</button>
          <button type="button" className="cmux-set-opener" disabled={busy} onClick={() => setConfirm(null)}>{copy.cancel}</button>
        </div>}
      </div>
    );
  };
  return (
    <section aria-label={copy.title} aria-busy={busy} style={{ overflowWrap: "anywhere" }}>
      {children(control)}
      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", justifyContent: "flex-end", padding: "8px 12px", gap: 8 }}>
        {footer && <div style={{ marginRight: "auto", minWidth: 0 }}>{footer}</div>}
        {busy && <div role="status">{status ? copy.buttons.busy : copy.buttons.loading}</div>}
        {error && <div role="alert">{error}</div>}
        <button type="button" className="cmux-set-opener" disabled={locked} onClick={() => void refresh()}>{copy.buttons.retry}</button>
      </div>
    </section>
  );
}
