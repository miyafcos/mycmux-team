// The AI tab names this window knows of. Kept free of other imports so that the
// label code can ask it without an import cycle.
import { create } from "zustand";
import type { StoredTabName } from "./ipc";

/** What 「名前を付け直す」 is doing on a tab; nothing once a new name is on it. */
export interface NamePress { state: "waiting" | "failed"; reason: string }

export const useTabNameStore = create<{ names: Record<string, StoredTabName>; presses: Record<string, NamePress> }>(
  () => ({ names: {}, presses: {} }),
);

/** The one form of a label, also used by name_store.rs. */
export const formatTabName = (name: string, number: number, project: string): string =>
  `${name}${number > 0 ? ` ${number}` : ""}${project ? ` · ${project}` : ""}`;

export const storedLabel = (entry: StoredTabName | undefined): string | undefined =>
  entry?.name ? formatTabName(entry.name, entry.number, entry.project) : undefined;

let listedFrom: Record<string, StoredTabName> | undefined;
let listed = new Set<string>();

/** Avoid clipping a full name while an update is held for typing. */
function labels(): Set<string> {
  const { names } = useTabNameStore.getState();
  if (names !== listedFrom) {
    listedFrom = names;
    listed = new Set<string>();
    for (const entry of Object.values(names)) {
      if (entry.previous) listed.add(entry.previous);
      if (entry.name) listed.add(storedLabel(entry)!);
    }
  }
  return listed;
}

/** Whether a label came from the AI: it is shown whole, never cut like a rule name. */
export const isAiTabName = (label: string): boolean => labels().has(label);

/** Only the current entry of the displayed conversation can own a suffix. */
export const aiNameProject = (entry: StoredTabName | undefined, label: string): string =>
  entry && storedLabel(entry) === label ? entry.project : "";
