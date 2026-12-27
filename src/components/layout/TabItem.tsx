import { memo, useState, useRef, useCallback, useEffect } from "react";
import { ATTENTION_REASON_COLOR, ATTENTION_REASON_LABEL, unseenAttentionLabel } from "../../lib/attentionPresentation";
import { resolveWorkspaceColor, workspaceRowBackground } from "../../lib/workspaceColors";
import { isPreparingLayoutQuit } from "../../lib/layoutQuit";
import PetSprite, { type PetSpriteState } from "../workspace/PetSprite";
import TabNameText from "../common/TabNameText";
import type { PaneTab } from "../../types";
import type { AttentionCategory } from "../../stores/sessionAttentionStore";
import "./TabItem.css";

interface TabItemProps {
  uiVariant?: "default" | "cmux";
  name: string;
  description?: string;
  tabCount: number;
  activeTabs?: readonly { tab: PaneTab; label: string }[];
  remainingTabCount?: number;
  notificationCount?: number;
  petState?: PetSpriteState;
  petAtlasUrl?: string;
  showPet?: boolean;
  /**
   * Tabs in this workspace carrying an attention the user has not looked at.
   * Distinct from notificationCount, which counts events rather than unread
   * state, so this gets its own indicator instead of a badge.
   */
  unseenAttentionCount?: number;
  /** Most urgent unseen category, used only to color the indicator. */
  unseenAttentionCategory?: AttentionCategory | null;
  /** Persisted workspace color (a palette hex) or undefined for no group. */
  color?: string;
  active: boolean;
  onClick: () => void;
  onClose: () => void;
  /**
   * Open the workspace menu (color, rename, new window) at the given screen
   * point. Lives on a hover button because right-click is not a reliable
   * gesture here: the native WebView2 menu it used to race is suppressed, and
   * some users disable right-click entirely.
   */
  onMenu?: (x: number, y: number) => void;
  onRename?: (newName: string) => void;
  /**
   * Bumped by the sidebar context menu to open inline rename without the user
   * having to double-click the row a second time.
   */
  renameSignal?: number;
}

// Mirrors the pane tab pill's AttentionUnreadDot: a hollow ring, colored by
// category, so "unseen" reads the same in the sidebar as it does on the pill.
// The count only appears above one.
function UnseenAttentionRing({ count, category }: { count: number; category: AttentionCategory }) {
  const color = ATTENTION_REASON_COLOR[category];
  const label = unseenAttentionLabel(category);
  return (
    <span
      className="cmux-badge-pop"
      role="img"
      title={label}
      aria-label={count > 1 ? `${label} ${count}` : label}
      style={{ display: "flex", alignItems: "center", gap: 3 }}
    >
      <span style={{
        width: 8,
        height: 8,
        borderRadius: "50%",
        border: `2px solid ${color}`,
        background: "transparent",
        boxSizing: "border-box",
        flexShrink: 0,
      }} />
      {count > 1 && (
        <span style={{ fontSize: "var(--cmux-text-10)", color, fontWeight: 600, lineHeight: 1 }}>{count}</span>
      )}
    </span>
  );
}

function WorkspaceName({ name, description, active }: Pick<TabItemProps, "name" | "description" | "active">) {
  const full = useRef<HTMLSpanElement>(null);
  const [showTail, setShowTail] = useState(false);

  useEffect(() => {
    if (!full.current || typeof ResizeObserver === "undefined") return;
    // Measure the uncut name so a wider sidebar or a smaller font can restore it.
    const observer = new ResizeObserver(([entry]) => {
      const line = parseFloat(getComputedStyle(entry.target).lineHeight);
      setShowTail(entry.contentRect.height > 2 * line + 1);
    });
    observer.observe(full.current);
    return () => observer.disconnect();
  }, []);

  return (
    <span className="cmux-workspace-name" title={description ? `${name}\n${description}` : name}
      style={{ fontWeight: active ? 600 : 500 }}>
      <span style={{ display: "block", overflow: "hidden", maxHeight: showTail ? "1.25em" : "2.5em" }}>
        <span className="cmux-workspace-name-full" ref={full}>{name}</span>
      </span>
      {showTail && <span className="cmux-workspace-name-tail" dir="rtl" aria-hidden="true"><bdi>{name}</bdi></span>}
    </span>
  );
}

export default memo(function TabItem({ uiVariant = "default", name, description, tabCount, activeTabs = [], remainingTabCount = 0, notificationCount, petState = "resting", petAtlasUrl, showPet = true, unseenAttentionCount = 0, unseenAttentionCategory = null, color, active, onClick, onClose, onMenu, onRename, renameSignal = 0 }: TabItemProps) {
  const hasUnseenAttention = unseenAttentionCount > 0 && unseenAttentionCategory !== null;
  const [editing, setEditing] = useState(false);
  const [editValue, setEditValue] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);
  const workspaceColor = resolveWorkspaceColor(color)?.value;

  useEffect(() => {
    if (editing) {
      setEditValue(name);
      setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 0);
    }
  }, [editing, name]);

  // Only a *change* of the signal opens the editor. Depending on the raw value
  // would re-open rename every time the parent hands down a fresh onRename
  // closure, which it does on nearly every sidebar render.
  const lastRenameSignal = useRef(renameSignal);
  useEffect(() => {
    if (renameSignal === lastRenameSignal.current) return;
    lastRenameSignal.current = renameSignal;
    if (onRename) setEditing(true);
  }, [renameSignal, onRename]);

  const commitRename = useCallback(() => {
    const trimmed = editValue.trim();
    if (!isPreparingLayoutQuit() && trimmed && trimmed !== name.trim() && onRename) {
      onRename(trimmed);
    }
    setEditing(false);
  }, [editValue, name, onRename]);

  const handleDoubleClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (onRename) setEditing(true);
  }, [onRename]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    // On a Mac the key that ends a conversion comes after its end, marked only by the key code.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Enter") commitRename();
    if (e.key === "Escape") setEditing(false);
  }, [commitRename]);

  return (
    <div
      onClick={onClick}
      onDoubleClick={handleDoubleClick}
      className={`tab-workspace-item${uiVariant === "cmux" ? " cmux-workspace-item" : ""}`}
      data-active-workspace={active ? "true" : undefined}
      data-workspace-color={workspaceColor ?? undefined}
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        // The row holds the pet, the labels and the badges side by side with no
        // gap of its own, so the sprite's feet touched the first tab name. 8 is
        // the same step the label row inside already uses, which keeps the card
        // reading as one rhythm rather than two.
        gap: 8,
        padding: "9px 10px 9px 12px",
        cursor: "pointer",
        // Two independent signals share this row, so they use disjoint
        // channels: the far-left 3px bar is the workspace group color, while
        // "active" stays the selected surface + inset ring + bold label. A
        // colored row keeps both by mixing the group tint *over* whichever
        // surface the active state already chose.
        background: workspaceRowBackground(
          workspaceColor,
          active,
          active ? "var(--cmux-selected)" : "transparent",
        ),
        color: active ? "var(--cmux-text)" : "var(--cmux-text-secondary)",
        fontSize: "var(--cmux-text-13)",
        fontFamily: "var(--cmux-font-ui)",
        userSelect: "none",
        borderRadius: uiVariant === "cmux" ? "0 6px 6px 0" : "0 6px 6px 0",
        borderLeft: workspaceColor
          ? `3px solid ${workspaceColor}`
          : active ? "3px solid var(--cmux-accent)" : "3px solid transparent",
        boxShadow: active ? "inset 0 0 0 1px color-mix(in srgb, var(--cmux-text) 10%, transparent)" : "none",
        margin: "0 8px 0 0",
        marginTop: "2px",
      } as React.CSSProperties & Record<string, string | number>}
    >
      {showPet && petAtlasUrl && (
        <PetSprite
          atlasUrl={petAtlasUrl}
          state={petState}
          height={40}
          animate={showPet}
        />
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 5, minWidth: 0, flex: 1 }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "2px 6px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: "1 1 auto" }}>
            {notificationCount ? (
              <span key={`waiting-${notificationCount}`} className="cmux-badge-pop" title={ATTENTION_REASON_LABEL.waiting} style={{
                background: "var(--status-waiting)",
                color: "var(--cmux-on-waiting)",
                fontSize: "var(--cmux-text-10)",
                fontWeight: "bold",
                borderRadius: "50%",
                width: "14px",
                height: "14px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0
              }}>
                {notificationCount}
              </span>
            ) : null}
            {editing ? (
              <input
                ref={inputRef}
                value={editValue}
                onChange={(e) => setEditValue(e.target.value)}
                onBlur={commitRename}
                onKeyDown={handleKeyDown}
                onClick={(e) => e.stopPropagation()}
                style={{
                  background: "var(--cmux-selected)",
                  border: "1px solid var(--cmux-accent, #007aff)",
                  borderRadius: 4,
                  color: "inherit",
                  fontSize: "inherit",
                  fontWeight: 600,
                  fontFamily: "inherit",
                  padding: "1px 4px",
                  outline: "none",
                  width: "100%",
                  minWidth: 0,
                }}
              />
            ) : (
              <WorkspaceName name={name} description={description} active={active} />
            )}
          </div>
          <div className="cmux-workspace-actions">
            <span className="cmux-pill" style={{
              flexShrink: 0,
              background: active ? "color-mix(in srgb, var(--cmux-text) 16%, transparent)" : "color-mix(in srgb, var(--cmux-text) 9%, transparent)",
              color: active ? "var(--cmux-text)" : "var(--cmux-text-tertiary)"
            }}>
              {/* The overflow line under this card reads "ほか N", so an English
                  plural here left one small card speaking two languages. */}
              タブ {tabCount}
            </span>
            {onMenu && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  const rect = e.currentTarget.getBoundingClientRect();
                  onMenu(rect.left, rect.bottom + 4);
                }}
                onDoubleClick={(e) => e.stopPropagation()}
                title="ワークスペースのメニュー"
                aria-haspopup="menu"
                className="tab-close-btn"
              >
                ⋮
              </button>
            )}
            <button
              onClick={(e) => {
                e.stopPropagation();
                onClose();
              }}
              title="ワークスペースを閉じる"
              className="tab-close-btn"
            >
              ×
            </button>
          </div>
        </div>
        {active && activeTabs.map(({ tab, label }) => (
          <span
            key={tab.id}
            title={label}
            style={{
              fontSize: "var(--cmux-text-12)",
              color: "var(--cmux-text-secondary)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              lineHeight: 1.2,
            }}
          >
            <TabNameText tab={tab} label={label} besides={[name]} />
          </span>
        ))}
        {active && remainingTabCount > 0 && (
          <span style={{ fontSize: "var(--cmux-text-12)", color: "var(--cmux-text-tertiary)", lineHeight: 1.2 }}>
            ほか {remainingTabCount}
          </span>
        )}
        {hasUnseenAttention && (
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {hasUnseenAttention && unseenAttentionCategory && (
              <UnseenAttentionRing count={unseenAttentionCount} category={unseenAttentionCategory} />
            )}
          </div>
        )}
      </div>
    </div>
  );
});
