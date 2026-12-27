import { useEffect, useRef, useState, type FormEvent } from "react";
import { getFeedbackDestinationStatus, saveFeedbackDestination, removeFeedbackDestination } from "./feedbackApi";
import { SettingRow } from "../settings/SettingControls";
import { dialogButtonStyle } from "../settings/tabStyles";
import { feedbackErrorMessage, feedbackStrings as strings } from "./feedbackStrings";
import { feedbackInputStyle } from "./feedbackStyles";

const smallButton = {
  ...dialogButtonStyle, padding: "3px 9px", fontSize: "var(--cmux-text-13)", fontFamily: "inherit", whiteSpace: "nowrap",
} as const;

export function FeedbackDestinationSection() {
  const [configured, setConfigured] = useState<boolean | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [statusFailed, setStatusFailed] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const targetInput = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  useEffect(() => {
    let active = true;
    void getFeedbackDestinationStatus().then(status => {
      if (typeof status?.configured !== "boolean") throw new Error("unknown_status");
      if (active) setConfigured(status.configured === true);
    }).catch(() => { if (active) { setStatusFailed(true); setError(strings.errors.storage); } });
    return () => { active = false; };
  }, []);
  async function save(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    const key = (keyInput.current?.value ?? "").trim();
    const target = (targetInput.current?.value ?? "").trim();
    if (!/^xoxb-[A-Za-z0-9-]+$/.test(key) || key.length > 512 || !/^[CGUW][A-Z0-9]{1,63}$/.test(target)) {
      setError(strings.errors.invalidDestination);
      return;
    }
    // Inputs are uncontrolled: protected values never enter React state, local storage, or a status response.
    if (keyInput.current) keyInput.current.value = "";
    if (targetInput.current) targetInput.current.value = "";
    pending.current = true; setBusy(true); setError("");
    try {
      const status = await saveFeedbackDestination(key, target);
      setConfigured(status.configured === true); setEditing(false);
    } catch (reason) { setError(feedbackErrorMessage(reason)); }
    finally { pending.current = false; setBusy(false); }
  }
  async function remove() {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try {
      const status = await removeFeedbackDestination();
      setConfigured(status.configured === true); setConfirming(false);
    } catch (reason) { setError(feedbackErrorMessage(reason)); }
    finally { pending.current = false; setBusy(false); }
  }
  const field = { ...feedbackInputStyle, fontSize: "var(--cmux-text-13)", width: 190, maxWidth: "100%" } as const;
  return (
    <section aria-label={strings.destinationHeading}>
      <SettingRow name={strings.destinationHeading} note={strings.destinationService}>
        <span role="status" style={{ fontSize: "var(--cmux-text-13)", overflowWrap: "anywhere" }}>
          {configured === undefined ? statusFailed ? strings.statusFailed : strings.checking : configured ? strings.configured : strings.unconfigured}
        </span>
        {(configured !== undefined || statusFailed) && !editing && !confirming && <>
          <button type="button" style={smallButton} onClick={() => { setEditing(true); setError(""); }}>
            {configured ? strings.change : strings.configure}
          </button>
          {configured !== false && <button type="button" style={smallButton} onClick={() => { setConfirming(true); setError(""); }}>{strings.remove}</button>}
        </>}
        {editing && <form onSubmit={event => { void save(event); }}>
          <fieldset disabled={busy} style={{ border: 0, padding: 0, margin: 0, display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, minWidth: 0 }}>
            <input ref={keyInput} aria-label={strings.token} placeholder={strings.token} type="password" autoComplete="new-password" spellCheck={false} maxLength={512} style={field} />
            <input ref={targetInput} aria-label={strings.destination} placeholder={strings.destination} autoComplete="off" spellCheck={false} maxLength={64} style={{ ...field, width: 130 }} />
            <button type="submit" disabled={busy} style={smallButton}>{busy ? strings.saving : strings.save}</button>
            <button type="button" disabled={busy} style={smallButton} onClick={() => { setEditing(false); setError(""); }}>{strings.stopEditing}</button>
          </fieldset>
        </form>}
        {confirming && <>
          <span style={{ fontSize: "var(--cmux-text-13)" }}>{strings.confirmRemove}</span>
          <button type="button" disabled={busy} style={smallButton} onClick={() => { void remove(); }}>{strings.removeDestination}</button>
          <button type="button" disabled={busy} style={smallButton} onClick={() => setConfirming(false)}>{strings.back}</button>
        </>}
      </SettingRow>
      {error && <div role="alert" style={{ padding: "0 16px 8px", fontSize: "var(--cmux-text-12)", color: "var(--cmux-red)" }}>{error}</div>}
    </section>
  );
}
