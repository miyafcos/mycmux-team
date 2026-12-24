import { useLayoutEffect, useMemo, useRef } from "react";
import { CheckCheck, ChevronLeft, ChevronRight, Filter, Lightbulb, List, Search } from "lucide-react";
import { DashboardCount } from "./DashboardUi";
import type { RefObject } from "react";

import { DashboardCardRow } from "./DashboardCardRow";
import { backgroundWorkKey } from "./BackgroundWorkBadge";
import { dashboardBackgroundWork } from "./dashboardActivity";
import { dashboardStrings } from "./dashboardStrings";
import type { DashboardCardModel } from "./dashboardModel";
import type { DashboardListMode } from "./dashboardTabOrder";
import type { DashboardListSection } from "./useDashboardTabOrder";

// 行の見た目と状態語は DashboardCardRow が持つ。詳細ペインが従来どおり
// このモジュールから取れるように、ここで通しておく。
export { displayStateColor, displayStateLabel, stallLabel, statePillStyle } from "./DashboardCardRow";

/** Flat ordering for background observation and the urgent Tab shortcut.
 * The displayed list freezes whole sections in useDashboardTabOrder. */
export function useFrozenCardOrder(
  cards: readonly DashboardCardModel[],
  frozen: boolean,
): DashboardCardModel[] {
  const frozenOrderRef = useRef<string[]>([]);
  return useMemo(() => {
    if (!frozen) {
      frozenOrderRef.current = cards.map((card) => card.tab.id);
      return [...cards];
    }
    const byId = new Map(cards.map((card) => [card.tab.id, card] as const));
    const kept: DashboardCardModel[] = [];
    for (const id of frozenOrderRef.current) {
      const card = byId.get(id);
      if (card) {
        kept.push(card);
        byId.delete(id);
      }
    }
    for (const card of cards) {
      if (byId.has(card.tab.id)) kept.push(card);
    }
    frozenOrderRef.current = kept.map((card) => card.tab.id);
    return kept;
  }, [cards, frozen]);
}

interface ProjectScroll {
  top: number;
  tabId?: string;
  offset: number;
  selected: string | null;
}

function listRows(list: HTMLElement) {
  return [...list.querySelectorAll<HTMLElement>("[data-dashboard-row]")];
}

export function DashboardSessionList({
  attentionCount,
  mode,
  onModeChange,
  sections,
  hideWorkspaceBadge,
  selectedTabId,
  replacedLauncherId,
  now,
  onSelect,
  onJump,
  onHoverChange,
  query,
  searchInputRef,
  onQueryChange,
  onListFocusChange,
  clearDoneCount,
  onClearDone,
  filteredSummary,
  attentionOpen,
  onOpenAttention,
  openTabIds,
  collapsed,
  onToggleCollapsed,
}: {
  attentionCount: number;
  mode: DashboardListMode;
  onModeChange: (mode: DashboardListMode) => void;
  sections: readonly DashboardListSection[];
  hideWorkspaceBadge: boolean;
  selectedTabId: string | null;
  replacedLauncherId?: string;
  now: number;
  onSelect: (tabId: string) => void;
  onJump: (card: DashboardCardModel) => void;
  onHoverChange: (hovered: boolean) => void;
  query: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onQueryChange: (query: string) => void;
  onListFocusChange: (focused: boolean) => void;
  onClose: () => void;
  clearDoneCount: number;
  onClearDone: () => void;
  filteredSummary: string | null;
  attentionOpen: boolean;
  onOpenAttention: () => void;
  openTabIds?: readonly string[];
  collapsed: boolean;
  onToggleCollapsed: () => void;
}) {
  const openIds = openTabIds ?? [];
  const scrollRef = useRef<HTMLDivElement>(null);
  const hoveredRef = useRef(false);
  const listPin = useRef<string | null>(null);
  useLayoutEffect(() => {
    const owner = listPin.current;
    if (owner && !sections.some(section => section.rows.some(({ card }) =>
      backgroundWorkKey(card) === owner && dashboardBackgroundWork(card)))) {
      listPin.current = null;
    }
  }, [sections]);

  const listRef = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  const projectScroll = useRef<ProjectScroll | null>(null);
  const previousMode = useRef(mode);
  const previousSelection = useRef<string | null>(null);

  function switchMode(next: DashboardListMode) {
    if (next === mode) return;
    const list = scrollRef.current;
    if (list && mode === "project") {
      const top = list.getBoundingClientRect().top;
      const first = listRows(list).find(row => row.getBoundingClientRect().bottom > top);
      projectScroll.current = {
        top: list.scrollTop, tabId: first?.dataset.dashboardRow, selected: selectedTabId,
        offset: first ? first.getBoundingClientRect().top - top : 0,
      };
    }
    onModeChange(next);
  }

  useLayoutEffect(() => {
    const list = scrollRef.current;
    if (!list) return;
    const changed = previousMode.current !== mode;
    previousMode.current = mode;
    const previousId = previousSelection.current;
    previousSelection.current = selectedTabId;
    // This is the same logical selection throughout the launch handover.
    if (!changed && (previousId === selectedTabId || previousId === replacedLauncherId)) return;
    if (changed && mode === "activity") {
      list.scrollTop = 0;
      return;
    }
    const saved = projectScroll.current;
    if (changed && saved && saved.selected === selectedTabId) {
      const anchor = listRows(list).find(row => row.dataset.dashboardRow === saved.tabId);
      if (anchor) list.scrollTop += anchor.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset;
      else list.scrollTop = saved.top;
      return;
    }
    if (!selectedTabId || (!changed && hoveredRef.current)) return;
    listRows(list).find(row => row.dataset.dashboardRow === selectedTabId)?.scrollIntoView({ block: "nearest" });
  }, [mode, selectedTabId, replacedLauncherId]);

  // A filtered or closed focused row can unmount without a blur event.
  useLayoutEffect(() => {
    if (focused.current && !listRef.current?.contains(document.activeElement)) {
      focused.current = false;
      onListFocusChange(false);
    }
  });

  return <div
    ref={listRef}
    onFocusCapture={() => { focused.current = true; onListFocusChange(true); }}
    onBlurCapture={event => {
      if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
      focused.current = false;
      onListFocusChange(false);
    }}
    role="group"
    aria-label={dashboardStrings.sessionListAriaLabel}
    aria-expanded={!collapsed}
    data-collapsed={collapsed ? "true" : "false"}
    onPointerEnter={() => { hoveredRef.current = true; onHoverChange(true); }}
    onPointerLeave={() => { hoveredRef.current = false; onHoverChange(false); }}
    className="cmux-dash-list is-attention"
  >
    <div className="cmux-dash-list-toolbar">
      <button
        type="button"
        data-session-list-toggle="true"
        className="cmux-dash-list-toggle"
        aria-pressed={collapsed}
        aria-label={collapsed ? dashboardStrings.sessionListExpandTitle : dashboardStrings.sessionListCollapseTitle}
        title={collapsed ? dashboardStrings.sessionListExpandTitle : dashboardStrings.sessionListCollapseTitle}
        onClick={onToggleCollapsed}
      >
        {collapsed ? <ChevronRight aria-hidden="true" /> : <ChevronLeft aria-hidden="true" />}
      </button>
      <div className="cmux-dash-list-search">
        <Search aria-hidden="true" className="cmux-dashboard-search-icon" />
        <input
          ref={searchInputRef}
          value={query}
          aria-label={dashboardStrings.searchPlaceholder}
          title={dashboardStrings.searchPlaceholder}
          placeholder={dashboardStrings.searchPlaceholder}
          onChange={(event) => onQueryChange(event.target.value)}
        />
        {filteredSummary ? <DashboardCount icon={Filter} count={Number(filteredSummary.match(/\d+/g)?.[0] ?? 0)} total={Number(filteredSummary.match(/\d+/g)?.[1] ?? 0)} label={filteredSummary} /> : null}
      </div>
    </div>
    <nav className="cmux-dashboard-list-tabs" aria-label="一覧の表示">
    <button type="button" aria-label="一覧" title="一覧" aria-pressed={!attentionOpen} onClick={() => { if (attentionOpen) onOpenAttention(); }}><List aria-hidden="true" /></button>
    <button
      type="button"
      data-attention-nav="true"
      className={`cmux-dash-attention-nav${attentionOpen ? " is-selected" : ""}`}
      aria-pressed={attentionOpen}
      aria-label={`${dashboardStrings.attentionTitle}（一覧で対応が必要なタブ ${attentionCount}件）`}
      title={`${dashboardStrings.attentionTitle} · ${dashboardStrings.attentionNavHint}`}
      onClick={onOpenAttention}
    >
      <Lightbulb aria-hidden="true" /><span>{attentionCount}</span>
    </button>
    </nav>
    {!collapsed && <div className="cmux-dash-list-order" role="group" aria-label={dashboardStrings.listOrder}>
      <button type="button" data-list-mode="project" aria-pressed={mode === "project"}
        onMouseDown={event => event.preventDefault()} onClick={() => switchMode("project")}>{dashboardStrings.listProjectRole}</button>
      <button type="button" data-list-mode="activity" aria-pressed={mode === "activity"}
        onMouseDown={event => event.preventDefault()} onClick={() => switchMode(mode === "activity" ? "project" : "activity")}>{dashboardStrings.listActivity}</button>
    </div>}
    <div ref={scrollRef} className="cmux-dash-list-scroll">
      {sections.map(section => <section key={section.key} className="cmux-dash-list-section" aria-label={section.title}>
        <div className="cmux-dash-list-heading">
          <span>{section.title}</span>
          <DashboardCount count={section.rows.length} label={section.title + " " + section.rows.length + "件"} />
        </div>
        {section.rows.map(({ card, depth, parentLabel, childAnswers }) => <DashboardCardRow
          key={card.tab.id}
          card={card}
          depth={depth}
          parentLabel={parentLabel}
          childAnswers={childAnswers}
          listPin={listPin}
          selected={card.tab.id === selectedTabId}
          open={openIds.includes(card.tab.id)}
          now={now}
          hideWorkspaceBadge={hideWorkspaceBadge}
          onSelect={onSelect}
          onJump={onJump}
        />)}
      </section>)}
    </div>
    <div className="cmux-dash-list-footer">
      {clearDoneCount > 0 ? <button type="button" aria-label={dashboardStrings.clearDoneButton(clearDoneCount)} title={dashboardStrings.clearDoneButton(clearDoneCount)} onClick={onClearDone}><CheckCheck aria-hidden="true" />{dashboardStrings.clearDoneButton(clearDoneCount)}</button> : null}

    </div>
  </div>;
}
