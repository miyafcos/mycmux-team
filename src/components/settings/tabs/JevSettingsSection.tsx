import { useEffect, useState } from "react";
import {
  jevErrorMessage, loadJevSettings, saveJevSettings, testJevConnection, useJevSettingsStore,
} from "../../../stores/jevSettingsStore";
import { jevSettingsStrings } from "../settingsStrings";
import { checkboxLabelStyle, dividerStyle, sectionHeadingStyle } from "../tabStyles";

const field = { width: "100%", maxWidth: 420, padding: "7px 9px", fontSize: 12 } as const;
const hint = { fontSize: 11, lineHeight: 1.65, color: "var(--cmux-text-dim)" } as const;

export function JevSettingsSection({ aiEnabled }: { aiEnabled: boolean }) {
  const settings = useJevSettingsStore();
  const [enabled, setEnabled] = useState(settings.enabled);
  const [model, setModel] = useState(settings.model);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  useEffect(() => { void loadJevSettings().catch(() => undefined); }, []);
  useEffect(() => {
    if (settings.loaded) { setEnabled(settings.enabled); setModel(settings.model); }
  }, [settings.loaded, settings.revision, settings.enabled, settings.model]);
  const run = async (action: "save" | "test") => {
    setBusy(action); setMessage(""); setError("");
    try {
      if (action === "test") {
        const ms = await testJevConnection(model, apiKey);
        setMessage(jevSettingsStrings.connectedMessage((ms / 1000).toFixed(2)));
      } else {
        await saveJevSettings(enabled, model, apiKey);
        setApiKey("");
        setMessage(enabled ? jevSettingsStrings.savedEnabledMessage : jevSettingsStrings.savedDisabledMessage);
      }
    } catch (caught) { setError(jevErrorMessage(caught)); }
    finally { setBusy(null); }
  };
  return <section aria-labelledby="jev-settings-heading">
    <div style={dividerStyle} />
    <h3 id="jev-settings-heading" style={sectionHeadingStyle}>{jevSettingsStrings.heading}</h3>
    <p style={hint}>{jevSettingsStrings.description}</p>
    <label style={checkboxLabelStyle}>
      <input type="checkbox" checked={enabled} disabled={!aiEnabled || Boolean(busy) || !settings.loaded}
        onChange={(event) => setEnabled(event.target.checked)} />
      <span>{jevSettingsStrings.enableLabel}</span>
    </label>
    {!aiEnabled ? <p style={hint}>{jevSettingsStrings.aiDisabledHint}</p> : null}
    <div style={{ display: "grid", gap: 12, marginTop: 14 }}>
      <label style={{ display: "grid", gap: 5, fontSize: 12 }}>
        {jevSettingsStrings.apiKeyLabel}
        <input type="password" value={apiKey} autoComplete="off" spellCheck={false} disabled={Boolean(busy)}
          placeholder={settings.hasApiKey ? jevSettingsStrings.apiKeyPlaceholderSaved : jevSettingsStrings.apiKeyPlaceholderEmpty}
          onChange={(event) => setApiKey(event.target.value)} style={field} />
      </label>
      <div style={hint}>{settings.hasApiKey ? jevSettingsStrings.apiKeyHintSaved : jevSettingsStrings.apiKeyHintEmpty}</div>
      <label style={{ display: "grid", gap: 5, fontSize: 12 }}>
        {jevSettingsStrings.modelLabel}
        <input value={model} autoComplete="off" spellCheck={false} disabled={Boolean(busy)}
          onChange={(event) => setModel(event.target.value)} style={field} />
      </label>
      <div style={hint}>{jevSettingsStrings.disclosure}</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" disabled={Boolean(busy) || (!apiKey.trim() && !settings.hasApiKey)}
          onClick={() => void run("test")}>{busy === "test" ? jevSettingsStrings.testBusy : jevSettingsStrings.testButton}</button>
        <button type="button" disabled={Boolean(busy) || !settings.loaded || (enabled && !apiKey.trim() && !settings.hasApiKey)}
          onClick={() => void run("save")}>{busy === "save" ? jevSettingsStrings.saveBusy : jevSettingsStrings.saveButton}</button>
        {!settings.loaded && settings.error ? <button type="button" onClick={() => void loadJevSettings().catch(() => undefined)}>{jevSettingsStrings.reloadButton}</button> : null}
      </div>
      {error || settings.error ? <div role="alert" style={{ ...hint, color: "var(--cmux-usage-warn)" }}>{error || settings.error}</div> : null}
      {message ? <div role="status" style={hint}>{message}</div> : null}
    </div>
  </section>;
}
