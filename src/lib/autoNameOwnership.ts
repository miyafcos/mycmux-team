import type { PaneTab } from "../types";
import type { WorkspaceConfig } from "./ipc";
/** What automatic naming saves when it could learn nothing. Screens never show it. */
export const UNKNOWN_AUTO_NAME = "作業内容未取得";
export const named = (value: string | undefined): string | undefined =>
  value?.trim() && !value.startsWith(UNKNOWN_AUTO_NAME) ? value : undefined;
/** For workspace names and other text that may carry the saved placeholder. */
export const shownName = (name: string): string => name.split(UNKNOWN_AUTO_NAME).join("名前未定");
export function isAutomaticNameTarget(tab: Pick<PaneTab, "label" | "labelSource" | "displayName" | "displayNameSource">): boolean {
  if (tab.labelSource === "user") return false;
  if (tab.displayName && tab.displayNameSource !== "auto") return false;
  if (tab.labelSource && !["user", "ai", "launch"].includes(tab.labelSource)) return false;
  if (tab.label?.trim() && !tab.labelSource && !/^[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)+$/.test(tab.label)) return false;
  return true;
}
/** Display ownership priority shared by presentation and sibling reservations. */
export function preferredTabName(tab: Pick<PaneTab, "label" | "labelSource" | "displayName">): string | undefined {
  const typed = tab.labelSource === "user" && tab.label?.trim() ? tab.label : undefined;
  return typed ?? named(tab.displayName) ?? named(tab.label);
}

export const TAB_NAME_VERSION = 1;
const AGENT_LABEL = /^[A-Za-z0-9-]+$/;

/** The version travels with the converted layout, even on an empty first save. */
export function releaseOlderNames(configs: WorkspaceConfig[], version = 0): WorkspaceConfig[] {
  if (version >= TAB_NAME_VERSION) return configs;
  return configs.map(workspace => ({
    ...workspace,
    // 「・ほか4」 is only ever written by automatic workspace naming.
    ...(!workspace.name_source && /・ほか\s*\d+$/u.test(workspace.name) ? { name_source: "auto" as const } : {}),
    panes: workspace.panes.map(pane => pane.tabs ? {
      ...pane,
      tabs: pane.tabs.map(tab => tab.label_source === "user" && (tab.origin?.kind === "agent" || !!tab.delegated_by_tab_id)
        && AGENT_LABEL.test(tab.label ?? "") ? { ...tab, label_source: "launch" as const } : tab),
    } : pane),
  }));
}
