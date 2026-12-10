import { useEffect, useId, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { AgentWireStatus } from "../../../lib/agentWireProduct";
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
        変更は次の起動時に反映します。対象は、新しい表示で始めた Codex の会話です。
      </div>
      {error && <div role="alert">{error}</div>}
      {status?.nextEnabled === null && <div role="status">次回の設定を確認できません。</div>}
    </div>
  );
}
