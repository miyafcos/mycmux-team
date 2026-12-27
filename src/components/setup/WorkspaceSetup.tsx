import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type { GridTemplateId } from "../../types";
import { captureInputFocusReturn } from "../../lib/focusController";
import { getGridTemplate } from "../../lib/gridTemplates";
import { normalizeCwd, workspaceNameFromCwd } from "../../lib/workspaceBootstrap";
import type { PaneLaunchSpec } from "../../lib/agentCatalog";
import { useLaunchAccountCheck } from "../../lib/tabAccounts";
import GridPicker from "./GridPicker";
import AgentSlotList from "./AgentSlotList";
import { setupStrings } from "./setupStrings";

export interface WorkspaceSetupResult {
  name: string;
  nameSource?: "auto";
  gridTemplateId: GridTemplateId;
  /** Empty means "wherever a PTY starts by default" (the home directory). */
  cwd: string;
  paneSpecs: Record<number, PaneLaunchSpec>;
}

interface WorkspaceSetupProps {
  /** Seeded from the workspace in front of the user when the dialog opened. */
  defaultCwd?: string;
  visible?: boolean;
  covered?: boolean;
  onLaunch: (result: WorkspaceSetupResult) => void;
  onCancel: () => void;
}

const mono = "var(--cmux-font-mono)";

const fieldLabelStyle: CSSProperties = {
  fontSize: "var(--cmux-text-12)",
  color: "var(--cmux-text-secondary)",
  marginBottom: 6,
  fontFamily: mono,
};

const inputStyle: CSSProperties = {
  width: "100%",
  backgroundColor: "transparent",
  color: "var(--cmux-text)",
  colorScheme: "inherit",
  border: "1px solid var(--cmux-border)",
  borderRadius: 4,
  padding: "6px 10px",
  fontSize: "var(--cmux-text-13)",
  fontFamily: mono,
  outline: "none",
  boxSizing: "border-box",
};

const buttonStyle: CSSProperties = {
  background: "transparent",
  border: "1px solid var(--cmux-border)",
  borderRadius: 4,
  color: "var(--cmux-text-secondary)",
  padding: "6px 16px",
  fontSize: "var(--cmux-text-12)",
  fontFamily: mono,
  cursor: "pointer",
};

export default function WorkspaceSetup({ defaultCwd, visible = true, covered = false, onLaunch, onCancel }: WorkspaceSetupProps) {
  const [name, setName] = useState("");
  const [gridId, setGridId] = useState<GridTemplateId>("1x1");
  const [cwd, setCwd] = useState(defaultCwd ?? "");
  const [paneSpecs, setPaneSpecs] = useState<Record<number, PaneLaunchSpec>>({});
  const setupRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    if (!visible) {
      returnFocus.current = null;
      return;
    }
    if (covered || returnFocus.current) return;
    returnFocus.current = captureInputFocusReturn();
    nameRef.current?.focus();
  }, [visible, covered]);

  const handleCancel = () => {
    const restore = returnFocus.current;
    onCancel();
    restore?.();
  };

  const template = getGridTemplate(gridId);
  // The folder names the workspace unless the user types over it, so choosing a
  // folder is usually the only thing this dialog needs.
  const derivedName = workspaceNameFromCwd(cwd);

  const draft = useMemo<WorkspaceSetupResult>(() => ({
    name: name.trim() || derivedName,
    nameSource: name.trim() ? undefined : "auto",
    gridTemplateId: gridId,
    cwd: normalizeCwd(cwd),
    paneSpecs,
  }), [cwd, derivedName, gridId, name, paneSpecs]);
  // Hidden slots retain their draft. Check the accounts in the active grid.
  const selected = useMemo(() => Object.entries(paneSpecs)
    .filter(([slot, spec]) => Number(slot) < template.paneCount && Boolean(spec.account))
    .map(([slot, spec]) => ({ slot: Number(slot), target: spec.target, account: spec.account! })), [paneSpecs, template.paneCount]);
  const accountCheck = useLaunchAccountCheck(selected, visible && !covered ? draft : null);

  const handleLaunch = () => {
    void accountCheck.run(
      () => setupRef.current !== null && !setupRef.current.closest("[inert]"),
      () => onLaunch(draft),
    );
  };

  const launchOnEnter = (event: React.KeyboardEvent) => {
    // On a Mac the key that ends a conversion comes after its end, marked only by the key code.
    if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) handleLaunch();
  };

  const handleBrowse = useCallback(async () => {
    try {
      const picked = await openDialog({
        directory: true,
        multiple: false,
        title: setupStrings.folderLabel,
        ...(cwd ? { defaultPath: cwd } : {}),
      });
      // null = cancelled: keep whatever was already in the field.
      if (typeof picked === "string" && picked.length > 0) setCwd(picked);
    } catch (error) {
      console.error("[workspace-setup] folder picker failed", error);
    }
  }, [cwd]);

  return (
    <div
      ref={setupRef}
      onKeyDown={event => {
        if (!visible || covered || event.key !== "Escape" || event.defaultPrevented
          || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        event.stopPropagation();
        handleCancel();
      }}
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        justifyContent: "center",
        alignItems: "center",
        background: "var(--cmux-bg)",
      }}
    >
      <div
        style={{
          width: 520,
          maxWidth: "calc(100% - 32px)",
          maxHeight: "calc(100% - 32px)",
          overflowY: "auto",
          background: "var(--cmux-surface)",
          border: "1px solid var(--cmux-border)",
          borderRadius: 8,
          padding: 24,
          display: "flex",
          flexDirection: "column",
          gap: 20,
        }}
      >
        <div
          style={{
            fontSize: "var(--cmux-text-14)",
            color: "var(--cmux-text)",
            fontFamily: mono,
            fontWeight: 600,
          }}
        >
          {setupStrings.title}
        </div>

        <div>
          <div style={fieldLabelStyle}>{setupStrings.nameLabel}</div>
          <input
            ref={nameRef}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={derivedName}
            onKeyDown={launchOnEnter}
            style={inputStyle}
          />
        </div>

        <div>
          <div style={fieldLabelStyle}>{setupStrings.folderLabel}</div>
          <div style={{ display: "flex", gap: 8 }}>
            <input
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              placeholder={setupStrings.folderPlaceholder}
              spellCheck={false}
              onKeyDown={launchOnEnter}
              style={{ ...inputStyle, flex: 1, minWidth: 0 }}
            />
            <button type="button" onClick={handleBrowse} style={buttonStyle}>
              {setupStrings.browse}
            </button>
          </div>
        </div>

        <GridPicker selected={gridId} onSelect={id => {
          setGridId(id);
          accountCheck.clearError();
        }} />
        <AgentSlotList
          visible={visible && !covered}
          paneCount={template.paneCount}
          specs={paneSpecs}
          onAccountRead={accountCheck.onListRead}
          onOpenAccountManagement={accountCheck.cancel}
          onChange={(slot, spec) => {
            setPaneSpecs(previous => ({ ...previous, [slot]: spec }));
            accountCheck.clearError();
          }}
        />

        {accountCheck.error && <div role="alert" style={{ color: "var(--cmux-red)", fontSize: "var(--cmux-font-size-xs)" }}>{accountCheck.error}</div>}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
          <button onClick={handleCancel} style={buttonStyle}>
            {setupStrings.cancel}
          </button>
          <button
            onClick={handleLaunch}
            disabled={accountCheck.checking}
            style={{
              ...buttonStyle,
              background: "var(--cmux-accent)",
              border: "none",
              color: "var(--cmux-on-accent)",
              fontWeight: 600,
            }}
          >
            {setupStrings.launch}
          </button>
        </div>
      </div>
    </div>
  );
}
