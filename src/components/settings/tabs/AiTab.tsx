import { useEffect, useRef, useState } from "react";
import { AI_PROVIDERS, aiProviderDef, classifyModelForProvider } from "../../../lib/aiModels";
import { getAppSettings, onAilogMirrorFullTextRootChanged, setAilogMirrorFullTextRoot } from "../../../lib/ipc";
import { useAiSettingsStore } from "../../../stores/aiSettingsStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import { useUiStore } from "../../../stores/uiStore";
import { aiSettingsStrings } from "../settingsStrings";
import { checkboxLabelStyle, checkboxLabelStyleFor, dialogButtonStyle, dividerStyle, sectionHeadingStyle } from "../tabStyles";
import { JevSettingsSection } from "./JevSettingsSection";

const CUSTOM_MODEL_VALUE = "__custom__";
const hintStyle = { marginTop: 4, fontSize: 11, lineHeight: 1.6, color: "var(--cmux-text-dim)" } as const;
const selectStyle = { width: 300, fontSize: 12, padding: "5px 8px" } as const;
const badgeStyle = {
  display: "inline-flex",
  alignItems: "center",
  padding: "2px 6px",
  borderRadius: 999,
  background: "var(--cmux-surface-raised)",
  color: "var(--cmux-text-dim)",
  fontSize: 10,
  fontWeight: 700,
  lineHeight: 1.2,
  whiteSpace: "nowrap",
} as const;

interface FeatureRowProps {
  label: string;
  badge?: string;
  disclosure: string;
  enabled: boolean;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

function FeatureRow({ label, badge, disclosure, enabled, checked, onChange }: FeatureRowProps) {
  return (
    <div style={{ opacity: !enabled ? 0.5 : 1 }} aria-disabled={!enabled || undefined}>
      <label style={checkboxLabelStyleFor(enabled)}>
        <input
          type="checkbox"
          checked={checked}
          disabled={!enabled}
          onChange={(event) => onChange(event.target.checked)}
        />
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <span>{label}</span>
          {badge ? <span style={badgeStyle}>{badge}</span> : null}
        </div>
      </label>
      <div style={hintStyle}>{disclosure}</div>
    </div>
  );
}

const FIXED_AI_FEATURES = [
  {
    key: "reportInboxSummary",
    label: aiSettingsStrings.features.reportInboxSummary.label,
    badge: aiSettingsStrings.automaticBadge,
    disclosure: aiSettingsStrings.features.reportInboxSummary.disclosure,
  },
  {
    key: "tabSweep",
    label: aiSettingsStrings.features.tabSweep.label,
    badge: aiSettingsStrings.manualBadge,
    disclosure: aiSettingsStrings.features.tabSweep.disclosure,
  },
  {
    key: "ailogSession",
    label: aiSettingsStrings.features.ailogSession.label,
    badge: aiSettingsStrings.manualBadge,
    disclosure: aiSettingsStrings.features.ailogSession.disclosure,
  },
  {
    key: "ailogBatch",
    label: aiSettingsStrings.features.ailogBatch.label,
    badge: aiSettingsStrings.manualBadge,
    disclosure: aiSettingsStrings.features.ailogBatch.disclosure,
  },
  {
    key: "tabRelayout",
    label: aiSettingsStrings.features.tabRelayout.label,
    badge: undefined,
    disclosure: aiSettingsStrings.features.tabRelayout.disclosure,
  },
] as const;

function AilogFullTextMirrorSettings() {
  const [root, setRoot] = useState<string | null>();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [readError, setReadError] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const readRevision = useRef(0);
  const latestSave = useRef(0);
  const confirmedSave = useRef(0);
  const title = aiSettingsStrings.mirrorTitle;

  useEffect(() => {
    let mounted = true;
    let loaded = false;
    let unlisten: (() => void) | undefined;
    const refresh = (savedRevision?: number) => {
      if (!mounted || (savedRevision !== undefined && savedRevision <= latestSave.current)) return;
      if (savedRevision !== undefined) latestSave.current = savedRevision;
      const observedSave = latestSave.current;
      const request = ++readRevision.current;
      const isCurrent = () => mounted && request === readRevision.current && observedSave >= confirmedSave.current;
      void getAppSettings().then((settings) => {
        if (!isCurrent()) return;
        const saved = settings.ailog_mirror_full_text_root?.trim() || null;
        confirmedSave.current = observedSave;
        setRoot(saved);
        setReadError(false);
        if (!loaded) {
          loaded = true;
          setDraft(saved ?? "");
        }
      }, () => {
        if (isCurrent() && (observedSave === 0 || observedSave > confirmedSave.current)) {
          setReadError(true);
        }
      });
    };
    void onAilogMirrorFullTextRootChanged(refresh).then((stop) => {
      if (!mounted) {
        stop();
        return;
      }
      unlisten = stop;
      refresh();
    }, () => refresh());
    return () => {
      mounted = false;
      unlisten?.();
    };
  }, []);

  async function save(next: string | null) {
    setSaving(true);
    setSaveError(undefined);
    try {
      const { root: saved, revision } = await setAilogMirrorFullTextRoot(next);
      if (revision >= latestSave.current) {
        latestSave.current = revision;
        if (revision > confirmedSave.current) {
          confirmedSave.current = revision;
          setRoot(saved);
          setReadError(false);
        }
        setDraft(saved ?? "");
      }
    } catch (cause) {
      setSaveError(cause === "ailog.mirror.root_not_absolute"
        ? aiSettingsStrings.mirrorNotAbsoluteError
        : aiSettingsStrings.mirrorSaveError);
    } finally {
      setSaving(false);
    }
  }

  const disabled = root === undefined || saving;
  const readMessage = readError
    ? root === undefined ? aiSettingsStrings.mirrorReadInitialError : aiSettingsStrings.mirrorReadRefreshError
    : undefined;
  const status = root === undefined ? (readError ? null : aiSettingsStrings.mirrorLoading)
    : readError ? aiSettingsStrings.mirrorUnconfirmed : root ?? aiSettingsStrings.mirrorDisabled;
  return (
    <section aria-label={title}>
      <div style={{ ...sectionHeadingStyle, marginTop: 24 }}>{title}</div>
      <div role="status" style={{ ...hintStyle, overflowWrap: "anywhere" }}>
        {status}
      </div>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!disabled && draft.trim()) void save(draft);
      }} style={{ display: "grid", gap: 8, marginTop: 8 }}>
        <label style={{ display: "grid", gap: 6 }}>
          {aiSettingsStrings.mirrorPathLabel}
          <input
            type="text"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            disabled={disabled}
            spellCheck={false}
          />
        </label>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="submit" disabled={disabled || !draft.trim()}>{aiSettingsStrings.mirrorSaveButton}</button>
          <button type="button" disabled={disabled || (!readError && root === null)} onClick={() => void save(null)}>{aiSettingsStrings.mirrorDisabled}</button>
        </div>
        {readMessage ? <div role="alert">{readMessage}</div> : null}
        {saveError ? <div role="alert">{saveError}</div> : null}
      </form>
    </section>
  );
}

interface AiTabProps {
  onNavigate?: (tab: "tabsAndInput") => void;
}

export function AiTab({ onNavigate }: AiTabProps = {}) {
  const provider = useAiSettingsStore((s) => s.aiProvider);
  const model = useAiSettingsStore((s) => s.aiModel);
  const enabled = useAiSettingsStore((s) => s.aiEnabled);
  const setProvider = useAiSettingsStore((s) => s.setAiProvider);
  const setModel = useAiSettingsStore((s) => s.setAiModel);
  const setEnabled = useAiSettingsStore((s) => s.setAiEnabled);
  const replyDraftSuggestionsEnabled = useSettingsStore((s) => s.replyDraftSuggestionsEnabled);
  const setReplyDraftSuggestionsEnabled = useSettingsStore((s) => s.setReplyDraftSuggestionsEnabled);

  const def = aiProviderDef(provider);
  const isPreset = def.presets.some((preset) => preset.id === model);
  const [customModelMode, setCustomModelMode] = useState(!isPreset);
  const [draft, setDraft] = useState(model);

  useEffect(() => {
    setCustomModelMode(!isPreset);
    setDraft(model);
  }, [isPreset, model]);

  const classification = classifyModelForProvider(provider, model);

  const openTabsAndInput = () => {
    if (onNavigate) onNavigate("tabsAndInput");
    else useUiStore.getState().requestSettingsTab("tabsAndInput");
  };

  return (
    <div>
      <label style={checkboxLabelStyle}>
        <input
          id="cmux-ai-enabled-checkbox"
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        <span>{aiSettingsStrings.enableLabel}</span>
      </label>
      <div style={hintStyle}>{aiSettingsStrings.enableHint}</div>

      <label style={{ display: "grid", gap: 6, marginTop: 24, fontSize: 12, fontWeight: 600 }}>
        <span>{aiSettingsStrings.providerTitle}</span>
        <select
          value={provider}
          disabled={!enabled}
          onChange={(event) => setProvider(event.target.value as typeof provider)}
          style={selectStyle}
        >
          {AI_PROVIDERS.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
        </select>
      </label>

      <label style={{ display: "grid", gap: 6, marginTop: 16, fontSize: 12, fontWeight: 600 }}>
        <span>{aiSettingsStrings.modelTitle}</span>
        <select
          value={customModelMode ? CUSTOM_MODEL_VALUE : model}
          disabled={!enabled}
          onChange={(event) => {
            if (event.target.value === CUSTOM_MODEL_VALUE) {
              setCustomModelMode(true);
              setDraft(model);
              return;
            }
            setCustomModelMode(false);
            setModel(event.target.value);
          }}
          style={selectStyle}
        >
          {def.presets.map((preset) => <option key={preset.id} value={preset.id}>{preset.id}</option>)}
          <option value={CUSTOM_MODEL_VALUE}>{aiSettingsStrings.customModelLabel}</option>
        </select>
      </label>
      {customModelMode ? (
        <input
          aria-label={aiSettingsStrings.customModelLabel}
          type="text"
          value={draft}
          disabled={!enabled}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => setModel(draft)}
          onKeyDown={(event) => {
            if (event.key === "Enter") setModel(draft);
          }}
          style={{ ...selectStyle, marginTop: 8 }}
        />
      ) : null}
      {classification === "likely-mismatch" && (
        <div style={{ ...hintStyle, color: "var(--cmux-usage-warn)" }}>
          {aiSettingsStrings.modelMismatch(def.label)}
        </div>
      )}
      {customModelMode && classification === "custom" ? <div style={hintStyle}>{aiSettingsStrings.modelCustom}</div> : null}

      <div style={{ ...sectionHeadingStyle, marginTop: 24 }}>{aiSettingsStrings.featureTitle}</div>
      <div style={{ display: "grid", gap: 14 }}>
        <FeatureRow
          label={aiSettingsStrings.features.replyDraft.label}
          badge={aiSettingsStrings.automaticOnReadBadge}
          disclosure={aiSettingsStrings.features.replyDraft.disclosure}
          enabled={enabled}
          checked={replyDraftSuggestionsEnabled}
          onChange={setReplyDraftSuggestionsEnabled}
        />

        <div>
          <div style={{ ...hintStyle, marginTop: 0, marginBottom: 8 }}>{aiSettingsStrings.fixedFeaturesHint}</div>
          <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 10, fontSize: 12, color: "var(--cmux-text)" }}>
            {FIXED_AI_FEATURES.map((item) => (
              <li key={item.key}>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  <span style={{ fontWeight: 600 }}>{item.label}</span>
                  {item.badge ? <span style={badgeStyle}>{item.badge}</span> : null}
                </div>
                <div style={hintStyle}>{item.disclosure}</div>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div style={dividerStyle} />
      <div style={sectionHeadingStyle}>{aiSettingsStrings.presendReadingLinkTitle}</div>
      <div style={{ ...hintStyle, marginTop: 0, marginBottom: 10 }}>
        {aiSettingsStrings.presendReadingLinkHint}
      </div>
      <button type="button" style={dialogButtonStyle} onClick={openTabsAndInput}>
        {aiSettingsStrings.presendReadingLinkAction}
      </button>

      <AilogFullTextMirrorSettings />
      <JevSettingsSection aiEnabled={enabled} />
    </div>
  );
}
