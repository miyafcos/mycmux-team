import { useEffect, useId, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { trialAgentNames, type AgentWireStatus, type TrialAgentSwitches } from "../../../lib/agentWireProduct";
import { checkboxLabelStyle } from "../tabStyles";

function newestStatus(current: AgentWireStatus | undefined, incoming: AgentWireStatus): AgentWireStatus {
  if (current && BigInt(current.nextRevision ?? "0") > BigInt(incoming.nextRevision ?? "0")) return current;
  return incoming;
}

export function TrialConversationSetting() {
  const hint = useId();
  const [status, setStatus] = useState<AgentWireStatus>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let mounted = true;
    const unlisten = listen<AgentWireStatus>("mycmux://agent-wire-next-setting", ({ payload }) => {
      if (mounted) setStatus(current => newestStatus(current, payload));
    }).catch(() => undefined);
    void invoke<AgentWireStatus>("agent_wire_status").then(value => {
      if (mounted) setStatus(current => newestStatus(current, value));
    }).catch(() => {
      if (mounted) setError("会話の表示の設定を確認できませんでした。");
    });
    return () => {
      mounted = false;
      void unlisten.then(stop => stop?.());
    };
  }, []);

  async function setNextEnabled(enabled: boolean) {
    setSaving(true);
    setError("");
    try {
      const value = await invoke<AgentWireStatus>("agent_wire_set_enabled", { enabled });
      setStatus(current => newestStatus(current, value));
    } catch {
      setError("次回の設定が保存されたか確認できませんでした。現在の表示は続けて使えます。");
    } finally {
      setSaving(false);
    }
  }

  async function setNextAgent(agent: keyof TrialAgentSwitches, enabled: boolean) {
    setSaving(true);
    setError("");
    try {
      const value = await invoke<AgentWireStatus>("agent_wire_set_agent_enabled", { agent, enabled });
      setStatus(current => newestStatus(current, value));
    } catch {
      setError("次回の設定が保存されたか確認できませんでした。現在の表示は続けて使えます。");
    } finally {
      setSaving(false);
    }
  }

  const agents = status?.runningEnabled ? status.agents : undefined;
  return (
    <div>
      <label style={checkboxLabelStyle}>
        <input
          type="checkbox"
          data-trial-conversation-setting
          checked={status?.nextEnabled === true}
          disabled={!status || saving}
          aria-describedby={hint}
          onChange={event => void setNextEnabled(event.target.checked)}
        />
        <span>会話の表示を試す</span>
      </label>
      <div id={hint} style={{ color: "var(--cmux-text-dim)", fontSize: 12, marginTop: 4 }}>
        {status && <>現在は{status.runningEnabled ? "オン" : "オフ"}です。</>}
        {agents ? "変更は次の起動時に反映します。" : "変更は次の起動時に反映します。対象は、会話の表示で始めた Codex の会話です。"}
      </div>
      {/* Review SB2-08: why this boot runs as OFF stays; what the next boot does follows its value. */}
      {status?.readReason === "ledgerUnreadable" && <div role="status" data-trial-ran-as-off>
        会話の表示の記録を読み取れないため、この起動ではオフで動いています。
        {status.nextEnabled === true && "次の起動でもう一度読みます。"}
      </div>}
      {status?.readReason === "ledgerNewer" && <div role="status" data-trial-ran-as-off>
        会話の表示の記録が新しい版の mycmux で書かれているため、この起動ではオフで動いています。
        {status.nextEnabled === true ? "mycmux を更新すると使えます。" : "mycmux を更新し、上の切替をオンにすると使えます。"}
      </div>}
      {agents && <fieldset data-trial-agent-settings style={{ border: "none", padding: 0, margin: "8px 0 0" }}>
        <legend style={{ fontSize: 12 }}>会話の表示で使うエージェント</legend>
        {(["gemini", "grok", "claude", "claude-codex"] as const).map(agent => <label key={agent} style={checkboxLabelStyle}>
          <input
            type="checkbox"
            data-trial-agent-setting={agent}
            checked={agents.next?.[agent] === true}
            disabled={saving}
            onChange={event => void setNextAgent(agent, event.target.checked)}
          />
          <span>{trialAgentNames[agent]}（現在は{agents.running[agent] ? "オン" : "オフ"}）</span>
        </label>)}
        <div style={{ color: "var(--cmux-text-dim)", fontSize: 12, marginTop: 4 }}>
          Codex は上の切替に従います。ほかのエージェントは、ここでオンにして mycmux を起動し直すと使えます。
        </div>
        {agents.next === null && <div role="status">エージェントの次回の設定を確認できません。</div>}
      </fieldset>}
      {error && <div role="alert">{error}</div>}
      {status?.nextEnabled === null && <div role="status">次回の設定を確認できません。</div>}
    </div>
  );
}
