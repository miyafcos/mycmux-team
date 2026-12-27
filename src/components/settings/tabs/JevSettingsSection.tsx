import { useEffect, useRef, useState } from "react";
import {
  DEFAULT_JEV_MODEL, jevErrorMessage, loadJevSettings, saveJevSettings, testJevConnection, useJevSettingsStore,
} from "../../../stores/jevSettingsStore";
import { useUiStore } from "../../../stores/uiStore";
import { SettingRow, SettingSegmented, SettingSwitch } from "../SettingControls";
import { jevSettingsStrings as strings } from "../settingsStrings";
import { dialogButtonStyle } from "../tabStyles";

const field = {
  boxSizing: "border-box", minWidth: 0, width: "100%", maxWidth: "22em",
  padding: "6px 9px", fontSize: "var(--cmux-text-12)",
} as const;
const note = {
  margin: "4px 16px 10px", color: "var(--cmux-text-secondary)", fontSize: "var(--cmux-text-12)",
} as const;
const keyLabel = "OpenRouter の API キー";

function reload() {
  void loadJevSettings().catch(() => undefined);
}

function JevFeedback({ error, message }: { error: string; message: string }) {
  const loadError = useJevSettingsStore((state) => state.error);
  if (loadError) return <div role="alert" style={note}>
    {loadError} <button type="button" style={dialogButtonStyle} onClick={reload}>{strings.reloadButton}</button>
  </div>;
  if (error) return <div role="alert" style={note}>{error}</div>;
  return message ? <div role="status" style={note}>{message}</div> : null;
}

export function JevSettingsSection({ aiEnabled }: { aiEnabled: boolean }) {
  const settings = useJevSettingsStore();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  useEffect(reload, []);
  const toggle = async (enabled: boolean) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await saveJevSettings(enabled, settings.model, "");
      setMessage(enabled ? strings.savedEnabledMessage : strings.savedDisabledMessage);
    } catch (caught) { setError(jevErrorMessage(caught)); }
    finally { setBusy(false); }
  };
  const openKey = () => {
    useUiStore.getState().requestSettingsTab("usage");
    // The title bar consumes the tab request before the destination mounts.
    useUiStore.setState({ requestedJevApiKey: true });
  };
  return <>
    <SettingRow name="Jev も使う" note="タブの役割を外部の AI が調べる・使った分だけ有料">
      {settings.hasApiKey
        ? <SettingSwitch label="Jev も使う" checked={settings.enabled} disabled={!aiEnabled || busy || !settings.loaded}
            onChange={(enabled) => void toggle(enabled)} />
        : <button type="button" style={dialogButtonStyle} disabled={!settings.loaded} onClick={openKey}>API キーを追加</button>}
    </SettingRow>
    <details style={note}>
      <summary>AI に送る物</summary>
      {strings.description} {strings.disclosure}
    </details>
    <JevFeedback error={error} message={message} />
  </>;
}

export function JevApiKeyRow() {
  const settings = useJevSettingsStore();
  const requested = useUiStore((state) => state.requestedJevApiKey);
  const [editing, setEditing] = useState(false);
  const [model, setModel] = useState(settings.model);
  const [hasDraft, setHasDraft] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(reload, []);
  useEffect(() => {
    if (!requested || !settings.loaded) return;
    useUiStore.setState({ requestedJevApiKey: false });
    setModel(settings.model);
    setEditing(true);
  }, [requested, settings.loaded, settings.model]);
  useEffect(() => {
    if (!editing) return;
    input.current?.scrollIntoView?.({ block: "center" });
    input.current?.focus({ preventScroll: true });
  }, [editing]);
  const edit = (open: boolean) => {
    setHasDraft(false);
    setModel(settings.model);
    setEditing(open);
    setMessage("");
    setError("");
  };
  const run = async (action: "save" | "test") => {
    const apiKey = input.current?.value ?? "";
    setBusy(action);
    setMessage("");
    setError("");
    try {
      if (action === "test") {
        const ms = await testJevConnection(editing ? model : settings.model, apiKey);
        setMessage(strings.connectedMessage((ms / 1000).toFixed(2)));
      } else {
        await saveJevSettings(settings.enabled, model, apiKey);
        edit(false);
      }
    } catch (caught) { setError(jevErrorMessage(caught)); }
    finally { setBusy(null); }
  };
  const disabled = !!busy || !settings.loaded;
  const needsKey = !settings.hasApiKey && !hasDraft;
  const models = [...new Set([DEFAULT_JEV_MODEL, "typesafe/jev-1.13-20260917", settings.model])];
  const test = <button type="button" style={dialogButtonStyle} disabled={disabled || needsKey}
    onClick={() => void run("test")}>{busy === "test" ? strings.testBusy : "接続を試す"}</button>;
  return <>
    <SettingRow name={keyLabel} note="タブ再配置で Jev を選んだときだけ使う">
      {editing ? <>
        <button type="button" style={dialogButtonStyle} disabled={disabled || needsKey}
          onClick={() => void run("save")}>{busy === "save" ? strings.saveBusy : "保存"}</button>
        <button type="button" style={dialogButtonStyle} disabled={disabled} onClick={() => edit(false)}>やめる</button>
      </> : <>
        {settings.hasApiKey && <><span>登録済み</span>{test}</>}
        <button type="button" style={dialogButtonStyle} disabled={disabled} onClick={() => edit(true)}>
          {settings.hasApiKey ? "変える" : "追加"}
        </button>
      </>}
    </SettingRow>
    {editing && <div style={{ ...note, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 6 }}>
      <input ref={input} type="password" aria-label={keyLabel} autoComplete="off" spellCheck={false}
        disabled={disabled} placeholder={settings.hasApiKey ? strings.apiKeyPlaceholderSaved : strings.apiKeyPlaceholderEmpty}
        onChange={(event) => setHasDraft(!!event.target.value.trim())} style={field} />
      <div className="cmux-jev-models">
        <SettingSegmented label={strings.modelLabel} value={model}
          options={models.map(value => ({ value, label: <span title={value}>{value}</span>, disabled }))}
          onChange={setModel} />
      </div>
      <label style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        {strings.modelLabel}
        <input value={model} autoComplete="off" spellCheck={false} disabled={disabled}
          onChange={(event) => setModel(event.target.value)} style={field} />
      </label>
      <div>{test}</div>
    </div>}
    {(settings.hasApiKey || editing) && <p style={note}>接続を試すと、短い確認データを送り、少額の利用料がかかります。</p>}
    <JevFeedback error={error} message={message} />
  </>;
}
