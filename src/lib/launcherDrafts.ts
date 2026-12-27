import { useCallback } from "react";
import { create } from "zustand";
import type { ClaudeLaunchProfile } from "./claudeLaunchProfile";

/**
 * Launch-menu input by tab id. It lives here, not in the component, so that a
 * menu mounted again shows what was typed, and two views of one menu share it.
 */
export interface LauncherDraft {
  query: string;
  name: string | null;
  specTarget: string | null;
  model: string;
  manualModel: boolean;
  effort: string;
  profile: ClaudeLaunchProfile;
  invalidFields: string[] | null;
  account: string;
  /** Set only while a directory row points away from the tab's own folder. */
  targetCwd: string | undefined;
}

const EMPTY: LauncherDraft = {
  query: "", name: null, specTarget: null, model: "", manualModel: false, effort: "",
  profile: {}, invalidFields: null, account: "", targetCwd: undefined,
};

const useDrafts = create<Record<string, LauncherDraft>>(() => ({}));

export const onLauncherDraftsChanged = useDrafts.subscribe;

type Next<K extends keyof LauncherDraft> = LauncherDraft[K] | ((current: LauncherDraft[K]) => LauncherDraft[K]);

export function setLauncherDraft<K extends keyof LauncherDraft>(tabId: string, key: K, next: Next<K>): void {
  const draft = useDrafts.getState()[tabId] ?? EMPTY;
  const value = typeof next === "function"
    ? (next as (current: LauncherDraft[K]) => LauncherDraft[K])(draft[key])
    : next;
  if (!Object.is(value, draft[key])) useDrafts.setState({ [tabId]: { ...draft, [key]: value } });
}

export function useLauncherDraft<K extends keyof LauncherDraft>(tabId: string, key: K) {
  const value = useDrafts((drafts) => (drafts[tabId] ?? EMPTY)[key]);
  const set = useCallback((next: Next<K>) => setLauncherDraft(tabId, key, next), [tabId, key]);
  return [value, set] as const;
}

export function clearLauncherDraft(tabId: string): void {
  const drafts = { ...useDrafts.getState() };
  if (!(tabId in drafts)) return;
  delete drafts[tabId];
  useDrafts.setState(drafts, true);
}

/** What the options panel holds counts only while the panel is open. */
const holdsInput = (draft: LauncherDraft): boolean => Boolean(draft.query.trim() || draft.targetCwd !== undefined
  || (draft.specTarget && (draft.name?.trim() || draft.model || draft.effort || draft.account
    || JSON.stringify(draft.profile) !== "{}")));

/** Menus holding unsent input. A rearrangement neither closes nor moves them. */
export const launcherDraftTabIds = (): ReadonlySet<string> => new Set(
  Object.entries(useDrafts.getState()).filter(([, draft]) => holdsInput(draft)).map(([tabId]) => tabId),
);
