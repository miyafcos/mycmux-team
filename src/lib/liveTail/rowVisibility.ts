/**
 * Which sidebar rows are actually on screen. The sidebar poll reads only these
 * tabs, so a long workspace list that is scrolled away costs nothing.
 * Rows report here from an IntersectionObserver (see LiveTailList.tsx).
 */
const visibleTabs = new Set<string>();
const listeners = new Set<() => void>();

export function setLiveTailRowVisible(tabId: string, visible: boolean): void {
  if (visible === visibleTabs.has(tabId)) return;
  if (visible) visibleTabs.add(tabId); else visibleTabs.delete(tabId);
  for (const listener of [...listeners]) listener();
}

export function isLiveTailRowVisible(tabId: string): boolean {
  return visibleTabs.has(tabId);
}

export function subscribeLiveTailRowVisibility(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Test isolation only. */
export function __resetLiveTailRowVisibilityForTests(): void {
  visibleTabs.clear();
}
