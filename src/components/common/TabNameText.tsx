import { isAutomaticNameTarget } from "../../lib/autoNameOwnership";
import { aiNameProject, useTabNameStore } from "../../lib/tabNameStore";
import { namingKey, tabNameIdentity, useAiNamingOn } from "../../lib/tabNames";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import type { PaneTab } from "../../types";

/**
 * A tab's name as screens write it: the project of an AI name follows in faint
 * type, so a narrow place cuts the project first. A project the surrounding
 * heading already says (`besides`) is left out.
 */
export default function TabNameText({ tab, label, besides }: {
  tab: PaneTab | undefined;
  label: string;
  besides?: readonly (string | undefined)[];
}) {
  const enabled = useAiNamingOn();
  const key = usePaneMetadataStore(state => tab && enabled && tab.displayNameSource === "auto"
    && tab.displayName === label && isAutomaticNameTarget(tab)
    ? namingKey(tabNameIdentity(tab, state.metadata[tab.sessionId], state.volatileMetadata[tab.sessionId]))
    : undefined);
  const project = useTabNameStore(state => key && aiNameProject(state.names[key], label));
  if (!project) return <>{label}</>;
  const name = label.slice(0, -` · ${project}`.length);
  return besides?.includes(project) ? <>{name}</>
    : <>{name}<span className="tab-name-project" style={{ opacity: 0.6, fontWeight: 400 }}> · {project}</span></>;
}
