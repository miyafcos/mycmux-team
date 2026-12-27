import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { useAgentServiceVisibility } from "../../../hooks/useAgentServiceVisibility";
import { useSettingsStore } from "../../../stores/settingsStore";
import { updateSyncedPersistedField } from "../../../stores/syncedPersist";
import { useLauncherDirsStore } from "../../../stores/launcherDirsStore";
import { revealInExplorer } from "../../../lib/ipc";
import type { LauncherDirSection } from "../../../lib/ipc";
import { RULE_TYPES, formatCandidate, readLastScan, readRule, ruleForm, ruleId, ruleSummary, ruleTypeLabel, ruleTypeNote, validateRuleForm } from "../../../lib/launcherDirsModel";
import type { LauncherRule, RuleForm, RuleMode } from "../../../lib/launcherDirsModel";
import { dirSections, launchItems, middleEllipsis } from "../../workspace/launcherModel";
import { AgentKindIcon } from "../../icons/AgentIcons";
import {
  SettingCard, SettingCheck, SettingDetail, SettingHeading, SettingOpener, SettingRow, SettingScreenName,
  SettingSegmented, SettingSwitch,
} from "../SettingControls";
import { dialogButtonStyle } from "../tabStyles";
import { ResumeTab } from "./ResumeTab";
import { launcherTabStrings as T } from "./launcherTabStrings";

const smallButton: CSSProperties = {
  ...dialogButtonStyle, padding: "3px 9px", fontSize: "var(--cmux-text-13)",
  fontFamily: "inherit", whiteSpace: "nowrap",
};
const noteStyle: CSSProperties = { fontSize: "var(--cmux-text-12)", color: "var(--cmux-text-secondary)", overflowWrap: "anywhere" };
const errorStyle: CSSProperties = { ...noteStyle, color: "var(--cmux-red)", padding: "0 16px 8px" };
const checksStyle: CSSProperties = { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: "4px 14px" };
const checkTextStyle: CSSProperties = { display: "inline-flex", alignItems: "center", flexWrap: "wrap", gap: 6 };
const toolsStyle: CSSProperties = { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "8px 16px" };
// Group names have no length limit, and buttons side by side do not wrap inside their frame.
const groupNameStyle: CSSProperties = {
  display: "inline-block", maxWidth: "12em", overflow: "hidden", textOverflow: "ellipsis",
  whiteSpace: "nowrap", verticalAlign: "bottom",
};

function formatWhen(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function EditableLabel({ value, disabled, onSave, onEmpty }: {
  value: string;
  disabled: boolean;
  onSave: (label: string) => void;
  onEmpty: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const activeEdit = useRef(false);
  const finish = (cancel = false) => {
    // Enter removes the input and can cause blur too. Only one may save.
    if (!activeEdit.current) return;
    activeEdit.current = false;
    setEditing(false);
    if (cancel) return;
    const label = draft.trim();
    if (!label) onEmpty();
    else if (label !== value) onSave(label);
  };
  if (editing) return (
    <input
      autoFocus
      value={draft}
      aria-label={T.editLabelTooltip}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={() => finish()}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === "Enter" || event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          finish(event.key === "Escape");
        }
      }}
      style={{
        width: "100%", minWidth: 0, boxSizing: "border-box", border: "1px solid var(--cmux-accent)",
        borderRadius: 4, background: "var(--cmux-surface)", color: "var(--cmux-text)",
        font: "inherit", padding: "2px 3px",
      }}
    />
  );
  return (
    <button
      type="button"
      disabled={disabled}
      title={`${T.editLabelTooltip}: ${value}`}
      onClick={() => { activeEdit.current = true; setDraft(value); setEditing(true); }}
      style={{
        background: "none", border: 0, borderBottom: "1px dashed var(--cmux-border)", padding: "2px 0",
        color: "inherit", cursor: disabled ? "default" : "text", font: "inherit", maxWidth: "100%",
        overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textAlign: "left",
      }}
    >
      {value}
    </button>
  );
}

const fieldStyle: CSSProperties = {
  width: "100%", minWidth: 0, boxSizing: "border-box", padding: "5px 7px", borderRadius: 4,
  border: "1px solid var(--cmux-border)", background: "var(--cmux-surface)", color: "var(--cmux-text)",
  font: "inherit", fontSize: "var(--cmux-text-13)",
};
const editorStyle: CSSProperties = { padding: "10px 16px", borderTop: "1px solid var(--cmux-border-hairline)" };
const fieldRow: CSSProperties = { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "5px 0" };
const modeOptions: ReadonlyArray<{ value: RuleMode; label: string }> = [
  { value: "suggest", label: T.modeSuggest },
  { value: "auto", label: T.modeAuto },
];

// What is typed lives in the caller, so closing the row or a reload keeps it.
function RuleEditor({ form, sections, busy, gone, onForm, onSave, onCancel }: {
  form: RuleForm; sections: LauncherDirSection[]; busy: boolean;
  /** The rule being edited was removed elsewhere: it can only be saved as a new one. */
  gone: boolean;
  onForm: (update: (old: RuleForm) => RuleForm) => void;
  onSave: (rule: LauncherRule) => Promise<boolean>; onCancel: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof RuleForm>(key: K, value: RuleForm[K]) => onForm((old) => ({ ...old, [key]: value }));
  const isGit = form.type === "git-parents", isFolder = form.type === "folder-root", isCwd = form.type === "session-cwd";
  const pick = async () => {
    try {
      const path = await openDialog({ directory: true, multiple: false, title: T.pickFolderForRule });
      if (typeof path === "string") onForm((old) => isGit ? { ...old, parents: [old.parents.trim(), path].filter(Boolean).join("\n") } : { ...old, root: path });
    } catch (error) { setError(String(error)); }
  };
  const textField = (key: "parents" | "root" | "depth_overrides" | "exclude_prefixes" | "exclude_names" | "exclude_substrings" | "top_level_exclude", label: string, multiline = true) => <label style={{ display: "block", marginTop: 8 }}>
    <span style={{ display: "block", ...noteStyle, marginBottom: 3 }}>{label}</span>
    {multiline ? <textarea aria-label={label} rows={3} value={form[key]} onChange={(event) => set(key, event.target.value)} style={{ ...fieldStyle, resize: "vertical", fontFamily: "var(--cmux-font-mono)" }} />
      : <input aria-label={label} value={form[key]} onChange={(event) => set(key, event.target.value)} style={fieldStyle} />}
  </label>;
  const numberField = (key: "window_days" | "max" | "depth" | "max_depth" | "min_sessions" | "min_mentions", label: string) => <label style={{ flex: "1 1 120px", minWidth: 0 }}>
    <span style={{ display: "block", ...noteStyle, marginBottom: 3 }}>{label}</span>
    <input aria-label={label} type="number" min="1" step="1" value={form[key]} onChange={(event) => set(key, event.target.value)} style={fieldStyle} />
  </label>;
  return <form noValidate style={editorStyle} onSubmit={(event) => {
    event.preventDefault();
    if (busy) return;
    const checked = validateRuleForm(gone ? { ...form, id: "" } : form, T);
    setError(checked.error);
    if (checked.rule) void onSave(checked.rule).then((saved) => { if (saved) onCancel(); });
  }}>
    <div style={{ fontWeight: 600, marginBottom: 8 }}>{form.id ? T.editorTitleEdit : T.editorTitleNew}{" \u00b7 "}{ruleTypeLabel(form.type, T)}</div>
    {gone && <div role="alert" style={{ ...noteStyle, color: "var(--cmux-red)", marginBottom: 8 }}>{T.editedRuleGone}</div>}
    <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <div className="cmux-launcher-rule-target" style={fieldRow}><span style={noteStyle}>{T.fieldSection}</span>
        <SettingSegmented label={T.fieldSection} value={form.section} options={sections.map((section) => ({ value: section.id, label: <span style={groupNameStyle} title={section.label}>{section.label}</span> }))} onChange={(value) => set("section", value)} />
      </div>
      <div style={fieldRow}><span style={noteStyle}>{T.fieldMode}</span>
        <SettingSegmented label={T.fieldMode} value={form.mode} options={modeOptions} onChange={(mode) => set("mode", mode)} />
      </div>
      {isGit ? textField("parents", T.fieldParents) : textField("root", isCwd ? T.fieldRootOptional : T.fieldRoot, false)}
      <button type="button" style={{ ...smallButton, marginTop: 4 }} onClick={() => { void pick(); }}>{T.pickFolderForRule}{isGit ? ` ${T.addFolderToList}` : ""}</button>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10, marginTop: 10 }}>
        {numberField("window_days", T.fieldWindowDays)}{numberField("max", T.fieldMax)}
        {!isGit && !isCwd && numberField("depth", T.fieldDepth)}
        {isFolder && numberField("max_depth", T.fieldMaxDepth)}
        {isCwd && numberField("min_sessions", T.fieldMinSessions)}
        {form.type === "session-mentions" && numberField("min_mentions", T.fieldMinMentions)}
      </div>
      {!isGit && !isCwd && <div style={noteStyle}>{T.fieldDepthHint}</div>}
      {!isGit && !isCwd && textField("depth_overrides", T.fieldDepthOverrides)}
      {(isGit || isFolder) && <>
        {textField("exclude_prefixes", T.fieldExcludePrefixes)}
        {isGit && textField("exclude_names", T.fieldExcludeNames)}
        {textField("exclude_substrings", T.fieldExcludeSubstrings)}
      </>}
      {isFolder && textField("top_level_exclude", T.fieldTopLevelExclude)}
      {error && <div role="alert" style={{ ...noteStyle, color: "var(--cmux-red)", marginTop: 8 }}>{error}</div>}
      <div style={{ ...fieldRow, marginTop: 8 }}>
        <button type="submit" style={smallButton}>{gone ? T.saveAsNewRule : T.saveRule}</button>
        <button type="button" style={smallButton} onClick={onCancel}>{T.cancelEdit}</button>
      </div>
    </fieldset>
  </form>;
}

type Part = "folders" | "candidates" | "rules" | "details";

export function LauncherTab({ onOpenCrsmPalette, onClose }: {
  onOpenCrsmPalette?: () => void;
  onClose?: () => void;
} = {}) {
  const serviceVisible = useAgentServiceVisibility();
  const hiddenIds = useSettingsStore((state) => state.launcherHiddenIds);
  const hidden = new Set(hiddenIds);
  const store = useLauncherDirsStore();
  const { view, load, loading } = store;
  const sections = useMemo(() => dirSections(view), [view]);
  const items = useMemo(() => launchItems(), []);
  const visibleAgents = useMemo(
    () => items.filter((entry) => entry.kind === "agent" && serviceVisible(entry.target)),
    [items, serviceVisible],
  );
  const webItems = useMemo(() => items.filter((entry) => entry.kind === "web"), [items]);
  const folderLabelsById = useMemo(
    () => new Map(sections.map((section) => [section.id, section.label])),
    [sections],
  );
  const renderedLaunchRowsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of visibleAgents) map.set(entry.target, entry.short);
    map.set("shell", T.terminalRow);
    for (const entry of webItems) map.set(entry.target, entry.short);
    map.set("resume", T.resumeRow);
    return map;
  }, [visibleAgents, webItems]);
  const hiddenGlobalAgentById = useMemo(
    () => new Map(items.filter((entry) => entry.kind === "agent" && !serviceVisible(entry.target)).map((entry) => [entry.target, entry.label])),
    [items, serviceVisible],
  );
  // The part the last operation belongs to and, inside it, the row it was made on.
  const [errorAt, setErrorAt] = useState<{ area: Part; row?: string }>({ area: "folders" });
  const [localError, setLocalError] = useState<string | null>(null);
  const [editingRule, setEditingRule] = useState<RuleForm | null>(null);
  const [choosingType, setChoosingType] = useState(false);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const scan = readLastScan(view?.doc.last_scan);
  const rules = view?.doc.rules ?? [];

  useEffect(() => { void load(); }, [load]);

  const toggle = (id: string, show: boolean) => {
    const storeState = typeof useSettingsStore.getState === "function" ? useSettingsStore.getState() : null;
    if (storeState && typeof storeState.setLauncherItemHidden === "function") {
      storeState.setLauncherItemHidden(id, !show);
      return;
    }
    updateSyncedPersistedField(useSettingsStore, "launcherHiddenIds", (stored) => {
      const base = Array.isArray(stored)
        ? stored.filter((entry): entry is string => typeof entry === "string")
        : hiddenIds;
      const next = new Set(base);
      if (show) next.delete(id);
      else next.add(id);
      return [...next];
    });
  };
  const run = (area: Part, operation: () => Promise<unknown>, row?: string) => {
    setErrorAt({ area, row });
    setLocalError(null);
    void operation().catch((error: unknown) => setLocalError(error instanceof Error ? error.message : String(error)));
  };
  const pickFolder = (sectionId: string) => run("folders", async () => {
    const path = await openDialog({ directory: true, multiple: false, title: T.pickFolderTitle });
    if (typeof path === "string") await store.addEntry(sectionId, path);
  }, `section:${sectionId}`);
  const emptyLabel = (row: string) => { setErrorAt({ area: "folders", row }); setLocalError("label is empty"); };
  const rawError = localError ?? store.error;
  const errorText = (() => {
    if (!rawError) return null;
    const bare = rawError.startsWith("invalid rule: ") ? rawError.slice("invalid rule: ".length) : rawError;
    if (bare === "scan already running") return T.scanBusy(errorAt.area === "rules" ? T.scanNow : T.refreshCandidates);
    if (bare === "label is empty") return T.labelEmpty;
    if (bare === "not a directory") return T.notADirectory;
    if (bare.startsWith("not a directory: ")) return T.validationNotADirectory(bare.slice("not a directory: ".length));
    if (bare.startsWith("path must be absolute: ")) return T.validationAbsolutePath(bare.slice("path must be absolute: ".length));
    if (bare === "path contains a line break") return T.validationLineBreakInPath;
    const sectionId = bare.match(/^already registered in (.+)$/)?.[1];
    if (sectionId) return T.alreadyRegistered(view?.doc.sections.find((section) => section.id === sectionId)?.label ?? sectionId);
    return T.saveFailed(rawError);
  })();
  // Under the row that was operated on; under its part when that row is not on screen.
  const rowsOnScreen = new Set<string>([
    ...sections.flatMap((section) => [`section:${section.id}`,
      ...(opened.has(`group-${section.id}`) ? section.items.map((item) => `item:${item.id}`) : [])]),
    ...(opened.has("candidates") ? (scan?.candidates ?? []).map((candidate) => `candidate:${candidate.path}`) : []),
    ...(opened.has("rules") ? rules.map((value) => `rule:${ruleId(value)}`) : []),
    ...(opened.has("rules") && editingRule ? [`rule:${editingRule.id}`] : []),
    ...(opened.has("ignored") ? (view?.doc.ignored_paths ?? []).map((path) => `ignored:${path}`) : []),
  ]);
  const errorKey = errorAt.row && rowsOnScreen.has(errorAt.row) ? errorAt.row : errorAt.area;
  const errorBlock = (key: string) => errorKey === key && errorText ? <div role="alert" style={errorStyle}>{errorText}</div> : null;

  const launchCheck = (id: string, label: string, iconKind?: string) => {
    const folder = folderLabelsById.get(id);
    return <SettingCheck key={id} checked={!hidden.has(id)} onChange={(show) => toggle(id, show)} label={
      <span style={checkTextStyle}>
        {iconKind ? <AgentKindIcon kind={iconKind} size={15} /> : null}
        {label}
        {folder ? <span style={noteStyle}>（{T.sharedFolderSectionToggleNote(folder)}）</span> : null}
      </span>
    } />;
  };
  const checksRow = (name: string, checks: ReactNode) => (
    <SettingRow name={name}><div role="group" aria-label={name} style={checksStyle}>{checks}</div></SettingRow>
  );
  const flip = (key: string) => setOpened((old) => {
    const next = new Set(old);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  const opener = (key: string, label: string) => (
    <SettingOpener open={opened.has(key)} controls={`cmux-launcher-${key}`} onToggle={() => flip(key)}>{label}</SettingOpener>
  );
  const under = (key: string, content: () => ReactNode) =>
    opened.has(key) ? <SettingDetail id={`cmux-launcher-${key}`}>{content()}</SettingDetail> : null;
  const action = (label: string, onClick: () => void, options: { disabled?: boolean; title?: string } = {}) => (
    <button type="button" style={smallButton} disabled={options.disabled ?? loading} title={options.title} onClick={onClick}>{label}</button>
  );
  const editingGone = !!editingRule?.id && !rules.some((value) => ruleId(value) === editingRule.id);
  const editor = (form: RuleForm) => <Fragment key={form.id || "new-rule"}>
    <RuleEditor form={form} sections={view?.doc.sections ?? []} busy={loading} gone={editingGone}
      onForm={(update) => setEditingRule((old) => old && update(old))}
      onCancel={() => setEditingRule(null)}
      onSave={(rule) => { setErrorAt({ area: "rules", row: `rule:${form.id}` }); setLocalError(null); return store.upsertRule(rule); }} />
    {errorBlock(`rule:${form.id}`)}
  </Fragment>;
  const scanNow = (area: "candidates" | "rules") => run(area, store.scanNow);
  const ruleLabel = (id: string) => {
    const rule = readRule(rules.find((value) => ruleId(value) === id));
    if (!rule) return T.ruleTypeUnknown;
    const section = view?.doc.sections.find((section) => section.id === rule.section)?.label ?? rule.section;
    return `${section} \u00b7 ${ruleTypeLabel(rule.type, T)}`;
  };
  const writtenAt = formatWhen(view?.doc.export.roots_txt_written_at ?? null);
  const mergedAt = formatWhen(view?.doc.export.last_external_merge_at ?? null);

  const itemRow = (item: (typeof sections)[number]["items"][number], manualIds: string[]) => {
    const index = manualIds.indexOf(item.id);
    const isManual = item.source === "manual";
    const key = `item:${item.id}`;
    const act = (operation: () => Promise<unknown>) => run("folders", operation, key);
    return <Fragment key={item.id}><SettingRow
      name={<EditableLabel value={item.label} disabled={loading} onEmpty={() => emptyLabel(key)} onSave={(label) => act(() => store.updateEntry(item.id, label))} />}
      note={<span style={{ overflowWrap: "anywhere" }}>
        <span title={item.path}>{middleEllipsis(item.path, 48)}</span>
        {item.mark ? <span title={T.markLegend}> {item.mark}</span> : null}
        {!item.exists ? <span style={{ color: "var(--cmux-red)" }}> {T.missing}</span> : null}
      </span>}>
      {isManual ? <>
        <button type="button" title={T.moveUp} aria-label={T.moveUp} disabled={loading || index === 0} style={smallButton} onClick={() => act(() => store.moveEntry(item.id, "up"))}>&#8593;</button>
        <button type="button" title={T.moveDown} aria-label={T.moveDown} disabled={loading || index === manualIds.length - 1} style={smallButton} onClick={() => act(() => store.moveEntry(item.id, "down"))}>&#8595;</button>
        {action(T.remove, () => act(() => store.removeEntry(item.id)))}
      </> : <>
        <span style={noteStyle}>{T.badgeAuto}</span>
        {action(T.pin, () => act(() => store.pinEntry(item.id)), { title: T.pinTooltip })}
        {action(T.ignore, () => act(() => store.ignorePath(item.path)), { title: T.ignoreTooltip })}
      </>}
    </SettingRow>{errorBlock(key)}</Fragment>;
  };
  const sectionRows = sections.map((section) => {
    const manualIds = section.items.filter((item) => item.source === "manual").map((item) => item.id);
    const missing = section.items.filter((item) => !item.exists).length;
    const launchRow = renderedLaunchRowsById.get(section.id);
    const hiddenService = hiddenGlobalAgentById.get(section.id);
    const shared = launchRow !== undefined ? T.sharedWithLaunchRowStatus(launchRow, !hidden.has(section.id))
      : hiddenService !== undefined ? T.sharedWithHiddenServiceNote(hiddenService) : null;
    return <Fragment key={section.id}>
      <SettingRow
        name={<EditableLabel value={section.label} disabled={loading} onEmpty={() => emptyLabel(`section:${section.id}`)} onSave={(label) => run("folders", () => store.setSectionLabel(section.id, label), `section:${section.id}`)} />}
        note={shared || missing ? <>
          {shared}
          {missing ? <span style={{ color: "var(--cmux-red)" }}> {T.missingCount(missing)}</span> : null}
        </> : undefined}>
        {action(T.pickFolder, () => pickFolder(section.id))}
        <span title={T.countByOrigin(manualIds.length, section.items.length - manualIds.length)}>
          {opener(`group-${section.id}`, T.count(section.items.length))}
        </span>
        {launchRow === undefined && <SettingSwitch label={`${section.label}: ${T.showSection}`} checked={!hidden.has(section.id)} onChange={(show) => toggle(section.id, show)} />}
      </SettingRow>
      {errorBlock(`section:${section.id}`)}
      {under(`group-${section.id}`, () => section.items.length === 0
        ? <div style={{ ...noteStyle, padding: "8px 16px" }}>{T.sectionEmpty}</div>
        : section.items.map((item) => itemRow(item, manualIds)))}
    </Fragment>;
  });

  const candidates = scan?.candidates ?? [];
  const results = Object.entries(scan?.results ?? {});
  const resultText = ([id, result]: (typeof results)[number]) =>
    `${result.error ? T.scanFailed(ruleLabel(id), result.error) : `${ruleLabel(id)}: ${result.count}`}${result.truncated ? ` (${T.scanTruncated})` : ""}`;
  const candidateRows = <>
    <SettingRow name={T.candidatesHeading} note={T.candidatesNote}>
      {action(store.scanning ? T.scanning : T.refreshCandidates, () => scanNow("candidates"), { disabled: loading || store.scanning })}
      {opener("candidates", T.count(candidates.length + (scan?.more ?? 0)))}
    </SettingRow>
    {results.filter(([, result]) => result.error).map((entry) => <div key={entry[0]} style={errorStyle}>{resultText(entry)}</div>)}
    {errorBlock("candidates")}
    {under("candidates", () => <>
      <div style={{ ...noteStyle, padding: "8px 16px" }}>
        <div role="status">{scan ? T.lastScan(formatWhen(scan.at)) : T.lastScanNever}</div>
        {results.filter(([, result]) => !result.error).map((entry) => <div key={entry[0]}>{resultText(entry)}</div>)}
        {scan && candidates.length === 0 && !scan.more && <div>{T.noCandidates}</div>}
      </div>
      {candidates.map((candidate) => {
        const formatted = formatCandidate(candidate, T);
        const key = `candidate:${candidate.path}`;
        return <Fragment key={candidate.path}><SettingRow name={candidate.label}
          note={<span style={{ overflowWrap: "anywhere" }}><span title={formatted.title}>{formatted.path}</span> {formatted.mark}{formatted.signal}</span>}>
          {view?.doc.sections.map((section) => <button key={section.id} type="button" disabled={loading}
            style={candidate.section === section.id ? { ...smallButton, fontWeight: 700 } : smallButton}
            title={T.registerTo(section.label)} aria-label={T.registerTo(section.label)}
            onClick={() => run("candidates", () => store.registerCandidate(section.id, candidate.path), key)}>{T.registerToOpen}<span style={groupNameStyle}>{section.label}</span>{T.registerToClose}</button>)}
          {action(T.ignore, () => run("candidates", () => store.ignorePath(candidate.path), key), { title: T.ignoreTooltip })}
        </SettingRow>{errorBlock(key)}</Fragment>;
      })}
      {scan && scan.more > 0 && <div style={{ ...noteStyle, padding: "8px 16px" }}>{T.moreCandidates(scan.more)}</div>}
    </>)}
  </>;

  const ruleRows = <>
    <SettingRow name={T.rulesHeading} note={view?.test_profile_active ? T.scheduleOffInTest : T.rulesSchedule}>
      {action(store.scanning ? T.scanning : T.scanNow, () => scanNow("rules"), { disabled: loading || store.scanning })}
      {opener("rules", T.ruleCount(rules.length))}
    </SettingRow>
    {errorBlock("rules")}
    {under("rules", () => <>
      {rules.length === 0 && <div style={{ ...noteStyle, padding: "8px 16px" }}>{T.noRules}</div>}
      {rules.map((value, index) => {
        const rule = readRule(value), id = ruleId(value);
        if (id && editingRule?.id === id) return <Fragment key={id}>{editor(editingRule)}</Fragment>;
        const type = rule ? ruleTypeLabel(rule.type, T) : T.ruleTypeUnknown;
        const section = rule ? view?.doc.sections.find((entry) => entry.id === rule.section)?.label ?? rule.section : null;
        const key = `rule:${id}`;
        return <Fragment key={id ?? `unknown-${index}`}><SettingRow name={type}
          note={rule ? `${ruleSummary(value, view?.home_path ?? "", T)} → ${section}` : undefined}>
          {rule && <SettingSegmented label={type} value={rule.mode}
            options={modeOptions.map((option) => ({ ...option, disabled: loading }))}
            onChange={(mode) => { if (mode !== rule.mode) run("rules", () => store.setRuleMode(rule.id, mode), key); }} />}
          {action(T.editRule, () => { if (rule) { setChoosingType(false); setEditingRule(ruleForm(rule.type, rule.section, rule)); } }, { disabled: loading || !rule })}
          {action(T.deleteRule, () => { if (id !== null) run("rules", () => store.deleteRule(id), key); }, { disabled: loading || id === null, title: T.deleteRuleNote })}
          {rule && <SettingSwitch label={`${type}: ${T.ruleEnabled}`} checked={rule.enabled} disabled={loading}
            onChange={(enabled) => run("rules", () => store.setRuleEnabled(rule.id, enabled), key)} />}
        </SettingRow>{errorBlock(key)}</Fragment>;
      })}
      {editingRule && (editingRule.id === "" || editingGone) && editor(editingRule)}
      {choosingType && <div style={toolsStyle}>
        {RULE_TYPES.map((type) => <button key={type} type="button" style={smallButton} title={ruleTypeNote(type, T)} disabled={loading} onClick={() => {
          setEditingRule(ruleForm(type, view?.doc.sections[0]?.id ?? "dev")); setChoosingType(false);
        }}>{ruleTypeLabel(type, T)}</button>)}
      </div>}
      <div style={toolsStyle}>
        <button type="button" style={smallButton} disabled={loading || editingRule !== null} aria-expanded={choosingType} onClick={() => setChoosingType(!choosingType)}>{T.addRule}</button>
      </div>
    </>)}
  </>;

  const ignored = view?.doc.ignored_paths ?? [];
  const fileNote = view ? (writtenAt ? T.rootsWrittenAt(writtenAt) : T.rootsNeverWritten) : undefined;
  const fileRows = <>
    <SettingRow name={T.ignoredHeading}>{opener("ignored", T.count(ignored.length))}</SettingRow>
    {under("ignored", () => ignored.length === 0 ? <div style={{ ...noteStyle, padding: "8px 16px" }}>{T.noCandidates}</div> : ignored.map((path) => (
      <Fragment key={path}>
        <SettingRow name={<span title={path} style={{ fontWeight: 400, overflowWrap: "anywhere" }}>{middleEllipsis(path, 72)}</span>}>
          {action(T.unignore, () => run("details", () => store.unignorePath(path), `ignored:${path}`))}
        </SettingRow>
        {errorBlock(`ignored:${path}`)}
      </Fragment>
    )))}
    {view && <SettingRow name={T.jsonLabel} note={fileNote}>
      {action(T.open, () => run("details", () => revealInExplorer(view.json_path)), { disabled: false, title: view.json_path })}
      {action(T.exportNow, () => run("details", store.exportRoots), { title: view.roots_txt_path })}
    </SettingRow>}
    {view?.doc.export.last_external_merge_at && <div style={{ ...noteStyle, padding: "0 16px 8px" }}>{T.externalMerged(mergedAt)}</div>}
    {errorBlock("details")}
  </>;

  return (
    <div style={{ minWidth: 0 }}>
      <SettingScreenName>{T.tabLabel}</SettingScreenName>
      <SettingCard>
        <SettingHeading>{T.launchHeading}</SettingHeading>
        {checksRow(T.rowAi, visibleAgents.map((entry) => launchCheck(entry.target, entry.short, entry.iconKind)))}
        {checksRow(T.rowWeb, webItems.map((entry) => launchCheck(entry.target, entry.short, entry.iconKind)))}
        {checksRow(T.rowOther, <>{launchCheck("shell", T.terminalRow)}{launchCheck("resume", T.resumeRow)}</>)}
      </SettingCard>
      <SettingCard>
        <SettingHeading>{T.foldersHeading}</SettingHeading>
        {loading && <div role="status" style={{ ...noteStyle, padding: "8px 16px" }}>{T.loading}</div>}
        {sectionRows}
        {errorBlock("folders")}
        {candidateRows}
        {ruleRows}
        {fileRows}
      </SettingCard>
      <ResumeTab onOpenCrsmPalette={onOpenCrsmPalette} onClose={onClose} />
    </div>
  );
}
