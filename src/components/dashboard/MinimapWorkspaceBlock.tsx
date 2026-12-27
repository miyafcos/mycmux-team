import { Plus } from "lucide-react";
import { useMemo, type CSSProperties, type MouseEvent as ReactMouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import type { DashboardDisplayState } from "./dashboardModel";
import { buildMinimapModel, minimapWorkspaceStrip } from "./minimapModel";
import { MinimapPaneCell } from "./MinimapPaneCell";
import type { Workspace } from "../../types";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useLiveBriefStore } from "../../stores/liveBriefStore";
import { useThemeStore } from "../../stores/themeStore";
import { resolveWorkspaceColor } from "../../lib/workspaceColors";
import { shownName } from "../../lib/autoNameOwnership";

const MINIMAP_MAP_PADDING_Y = 8;
const MINIMAP_CELL_PADDING_COLLAPSED = 10;
const MINIMAP_CELL_PADDING_EXPANDED = 10;
const MINIMAP_ROW_COLLAPSED = 64;
// 84px budget = agent/CTX/age row + state row + two title lines + gaps/padding/borders.
const MINIMAP_ROW_EXPANDED = 84;
const MINIMAP_COLUMN_GAP = 4;
const MINIMAP_CHIP_GAP_COLLAPSED = 4;
const MINIMAP_CHIP_GAP_EXPANDED = 5;
// .cmux-minimap-pane-grip is a 7px band at the top of each cell.
const MINIMAP_PANE_GRIP_HEIGHT = 7;
// .cmux-minimap-cell has a 1px hairline border and box-sizing: border-box.
const MINIMAP_CELL_BORDER_Y = 2;

function chipGapPx(expanded: boolean): number {
  return expanded ? MINIMAP_CHIP_GAP_EXPANDED : MINIMAP_CHIP_GAP_COLLAPSED;
}

// Heights stay discrete px values (not `auto`) so the 180ms height transition
// still animates. The stack already scrolls, so this is not clamped.
export function minimapCellHeightPx(chipCount: number, expanded: boolean): number {
  const chips = Math.max(0, chipCount);
  const chip = expanded ? MINIMAP_ROW_EXPANDED : MINIMAP_ROW_COLLAPSED;
  const cellPad = expanded ? MINIMAP_CELL_PADDING_EXPANDED : MINIMAP_CELL_PADDING_COLLAPSED;
  const gap = chipGapPx(expanded);
  // A tab-less pane still needs one row of budget: it renders the "空きタブ"
  // line, and without it the cell collapses to ~19px where the five drop zones
  // overlap and the centre (merge) target disappears.
  const rows = Math.max(1, chips);
  const chipStack = rows * chip + (rows - 1) * gap;
  const gripBlock = MINIMAP_PANE_GRIP_HEIGHT + gap;
  return cellPad * 2 + MINIMAP_CELL_BORDER_Y + gripBlock + chipStack;
}

export function minimapMapHeightPx(columnChipCounts: readonly (readonly number[])[], expanded: boolean): number {
  const columns = columnChipCounts.length > 0 ? columnChipCounts : [[0]];
  let maxColumn = 0;
  for (const cells of columns) {
    const rows = cells.length > 0 ? cells : [0];
    let columnHeight = 0;
    for (let index = 0; index < rows.length; index += 1) {
      if (index > 0) columnHeight += MINIMAP_COLUMN_GAP;
      columnHeight += minimapCellHeightPx(rows[index] ?? 0, expanded);
    }
    maxColumn = Math.max(maxColumn, columnHeight);
  }
  return MINIMAP_MAP_PADDING_Y * 2 + maxColumn;
}

export function MinimapWorkspaceBlock({ workspace, selectedTabId, selectedTabIds, openColumnByTabId, groupPulseTabIds, displayStateByTabId, expanded, activePaneId, now, onToggle, onAddTab, onSelect, onSelectGroup, onJump }: {
  workspace: Workspace;
  selectedTabId: string | null;
  selectedTabIds: ReadonlySet<string>;
  /** tabId -> chat column index, built once by the panel. */
  openColumnByTabId: ReadonlyMap<string, number>;
  groupPulseTabIds: ReadonlySet<string>;
  displayStateByTabId: ReadonlyMap<string, DashboardDisplayState>;
  expanded: boolean;
  activePaneId: string | null;
  /** Panel clock, so elapsed values re-evaluate without a PTY subscription. */
  now: number;
  onToggle: () => void;
  onAddTab?: () => void;
  onSelect: (tabId: string, event: ReactMouseEvent<HTMLButtonElement>) => void;
  onSelectGroup: (tabId: string) => void;
  onJump?: (workspaceId: string, paneId: string, tabId: string) => void;
}) {
  // Read (not subscribe): backendLastOutputAt ticks with every PTY write, and a
  // subscription here would re-render the whole minimap on that cadence. The
  // panel clock re-renders us instead, and the snapshot reference is a memo
  // dependency so a genuinely new snapshot still rebuilds the model.
  // Subscribe only to identity changes; PTY output still rides the panel clock.
  const liveMarks = usePaneMetadataStore(useShallow(state => workspace.panes.flatMap(pane =>
    pane.tabs.map(tab => JSON.stringify([tab.sessionId,
      state.volatileMetadata[tab.sessionId]?.liveAgentKind,
      state.volatileMetadata[tab.sessionId]?.ptyAlive,
      state.volatileMetadata[tab.sessionId]?.liveAgentObservationKnown,
      state.volatileMetadata[tab.sessionId]?.processTitle,
      state.metadata[tab.sessionId]?.agentKind,
      state.metadata[tab.sessionId]?.cwd])))));
  const volatileMetadata = usePaneMetadataStore.getState().volatileMetadata;
  // CTX% is snapshotted on the panel clock (same 30s tick as elapsed age) so
  // livebrief updates do not re-render the whole minimap every second.
  const model = useMemo(
    () => {
      const briefs = useLiveBriefStore.getState().briefsBySession;
      const contextPctBySession: Record<string, number | undefined> = {};
      for (const [sessionId, brief] of Object.entries(briefs)) {
        const pct = brief?.telemetry?.context?.pct;
        if (pct != null) contextPctBySession[sessionId] = pct;
      }
      return buildMinimapModel(workspace, { activePaneId, metadataBySession: volatileMetadata, contextPctBySession });
    },
    [activePaneId, liveMarks, volatileMetadata, workspace, now],
  );
  const uiDensity = useThemeStore(state => state.uiDensity);
  // shareValues quantizes equal thirds into 3334/3333/3333 out of 10,000.
  const unevenColumns = model.columns.some(column => Math.abs(column.widthShare - (model.columns[0]?.widthShare ?? 0)) > 1e-4 + Number.EPSILON);
  const strip = useMemo(() => minimapWorkspaceStrip(model, displayStateByTabId), [displayStateByTabId, model]);
  const { rowCount, mapStyle } = useMemo(() => {
    const columnChipCounts = model.columns.map((column) => column.cells.map((cell) => cell.chips.length));
    return {
      rowCount: Math.max(1, ...model.columns.map((column) => column.cells.length)),
      mapStyle: { "--minimap-map-height": `${minimapMapHeightPx(columnChipCounts, expanded)}px` } as CSSProperties,
    };
  }, [expanded, model]);
  // 実画面のサイドバー (ワークスペース一覧)と同じ解決 (TabItem 参照): 未設定の WS には色を発明しない。
  const workspaceColor = resolveWorkspaceColor(workspace.color)?.value;
  return <section className={`cmux-minimap-workspace${expanded ? " is-expanded" : ""}`} data-minimap-workspace={workspace.id} style={workspaceColor ? { "--minimap-ws": workspaceColor } as CSSProperties : undefined}>
    <button type="button" className="cmux-minimap-workspace-header" aria-expanded={expanded} onClick={onToggle} title={shownName(workspace.name)} aria-label={`${shownName(workspace.name)} — タブ ${strip.tabCount}${strip.waitingCount > 0 ? `、返答待ち ${strip.waitingCount}件` : ""}`}>
      <span className="cmux-minimap-workspace-swatch" aria-hidden="true" />
      <span className="cmux-minimap-workspace-name" title={shownName(workspace.name)}>{shownName(workspace.name)}</span>
      <span className="cmux-minimap-workspace-summary"><span className="cmux-minimap-workspace-count">タブ {strip.tabCount}</span><span className="cmux-minimap-workspace-collapse" aria-hidden="true">{expanded ? "▾" : "▸"}</span></span>
    </button>
    {onAddTab ? <button type="button" className="cmux-minimap-add-tab" data-minimap-add-tab={workspace.id}
      aria-label={shownName(workspace.name) + " にタブを追加"} title="＋タブ" onClick={onAddTab} disabled={!workspace.panes.length}>
      <Plus aria-hidden="true" />タブ
    </button> : null}
    <div className={`cmux-minimap-map${expanded ? " is-expanded" : ""}`} data-minimap-expanded={expanded || undefined} data-minimap-row-count={rowCount} data-minimap-column-count={model.columns.length} data-minimap-density={uiDensity} data-minimap-tight-columns={unevenColumns || model.columns.length >= 5 || (uiDensity === "relaxed" && model.columns.length === 4) || undefined} style={mapStyle}>
      {model.columns.map((column) => <div key={column.index} className="cmux-minimap-column" style={{ flexGrow: column.widthShare }}>
        {column.cells.map((cell) => <MinimapPaneCell key={cell.paneId} cell={cell} workspaceId={workspace.id} selectedTabId={selectedTabId} selectedTabIds={selectedTabIds} openColumnByTabId={openColumnByTabId} groupPulseTabIds={groupPulseTabIds} displayStateByTabId={displayStateByTabId} expanded={expanded} now={now} minHeight={minimapCellHeightPx(cell.chips.length, expanded)} onSelect={onSelect} onSelectGroup={onSelectGroup} onJump={onJump} />)}
      </div>)}
    </div>
  </section>;
}
