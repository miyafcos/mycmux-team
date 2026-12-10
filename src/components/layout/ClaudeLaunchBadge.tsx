import { useEffect, useState } from "react";
import { AgentKindIcon } from "../icons/AgentIcons";
import { readClaudeLaunchProfile } from "../../lib/ipc";
import { selectedClaudeCollabTools, type ClaudeLaunchProfile } from "../../lib/claudeLaunchProfile";
import { launcherStrings as S } from "../workspace/launcherStrings";

export function ClaudeLaunchBadge({ profile }: { profile?: ClaudeLaunchProfile | null }) {
  if (!profile) return null;
  const tools = selectedClaudeCollabTools(profile);
  const collaboration = tools.map(({ id, label }) => {
    const pick = profile.collab?.[id];
    return label + " (" + ([pick?.models?.join(", "), pick?.effort].filter(Boolean).join("・") || S.specDefault) + ")";
  }).join("、");
  const tooltip = [
    collaboration && S.collabLabel + "：" + collaboration,
    profile.subagent_models?.length ? S.subagentLabel + "：" + profile.subagent_models.join(", ") : "",
  ].filter(Boolean).join("／");
  if (!tooltip) return null;
  return (
    <span data-claude-launch-badge title={tooltip} aria-label={tooltip}
      style={{ display: "inline-flex", flex: "0 0 auto", alignItems: "center", gap: 2 }}>
      {tools.length > 0 ? tools.map(({ id }) => (
        <AgentKindIcon key={id} kind={id === "agy" ? "antigravity" : id} size={12} />
      )) : <AgentKindIcon kind="claude" size={12} />}
    </span>
  );
}

export function ClaudeSessionLaunchBadge({ kind, sessionId }: { kind?: string; sessionId?: string }) {
  const id = kind === "claude" ? sessionId : undefined;
  const [result, setResult] = useState<{ id: string; profile: ClaudeLaunchProfile | null }>();
  useEffect(() => {
    if (!id) return;
    let live = true;
    void readClaudeLaunchProfile(id).then((profile) => {
      if (live) setResult({ id, profile });
    }).catch(() => {});
    return () => { live = false; };
  }, [id]);
  return <ClaudeLaunchBadge profile={result && result.id === id ? result.profile : undefined} />;
}
