import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-shell";
import {
  getPocketEntry,
  getPocketSetup,
  setPocketEnabled,
  type PocketEntry,
  type PocketSetup,
  type PocketStage,
  type PocketStages,
} from "../../../lib/ipc";
import { settingsStrings } from "../settingsStrings";
import { dialogButtonStyle, sectionHeadingStyle } from "../tabStyles";

export const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";
export const TAILSCALE_HTTPS_ADMIN_URL = "https://login.tailscale.com/admin/dns";

const STAGE_ORDER: { key: keyof PocketStages; label: string }[] = [
  { key: "tailscale_installed", label: settingsStrings.pocketStageTailscaleInstalled },
  { key: "tailscale_login", label: settingsStrings.pocketStageTailscaleLogin },
  { key: "https_certificate", label: settingsStrings.pocketStageHttps },
  { key: "server", label: settingsStrings.pocketStageServer },
  { key: "published", label: settingsStrings.pocketStagePublished },
];

function stageText(stage: PocketStage): string {
  if (stage === "ok") return settingsStrings.pocketStageDone;
  if (stage === "todo") return settingsStrings.pocketStageTodo;
  return settingsStrings.pocketStageWaiting;
}

/** What to do about the first step that is not done yet. */
function nextStepHint(setup: PocketSetup): { text: string; link?: { label: string; url: string } } | null {
  const s = setup.stages;
  if (s.tailscale_installed === "todo") {
    return {
      text: settingsStrings.pocketHintInstall,
      link: { label: settingsStrings.pocketHintInstallLink, url: TAILSCALE_DOWNLOAD_URL },
    };
  }
  if (s.tailscale_login === "todo") return { text: settingsStrings.pocketHintLogin };
  if (s.https_certificate === "todo") {
    return {
      text: settingsStrings.pocketHintHttps,
      link: { label: settingsStrings.pocketHintHttpsLink, url: TAILSCALE_HTTPS_ADMIN_URL },
    };
  }
  if (s.server === "todo") {
    return { text: setup.enabled ? settingsStrings.pocketHintServerRetrying : settingsStrings.pocketHintServer };
  }
  if (s.published === "todo") return { text: settingsStrings.pocketHintPublish };
  return null;
}

function errorText(code: string): string {
  if (!code) return "";
  const known = settingsStrings.pocketErrors as Record<string, string>;
  return known[code] ?? settingsStrings.pocketUnknownError;
}

const panelStyle = {
  border: "1px solid var(--cmux-border)",
  borderRadius: 6,
  padding: 12,
  fontSize: 12,
  lineHeight: 1.65,
  color: "var(--cmux-text)",
} as const;

export function PocketTab() {
  const [setup, setSetup] = useState<PocketSetup | null>(null);
  const [busy, setBusy] = useState(false);
  const [entry, setEntry] = useState<PocketEntry | null>(null);
  const [loading, setLoading] = useState(true);
  const [lookupError, setLookupError] = useState(false);
  const [msg, setMsg] = useState("");
  const requestSeq = useRef(0);
  const mounted = useRef(false);

  const loadEntry = async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setMsg("");
    // The setup panel is an extra: when it cannot be read, the entry (QR and
    // URL) still shows exactly as before.
    const setupRequest: Promise<PocketSetup | null> = Promise.resolve()
      .then(() => getPocketSetup())
      .then((value) => value ?? null)
      .catch((e) => {
        console.error("Failed to read the pocket setup", e);
        return null;
      });
    try {
      const next = await getPocketEntry();
      if (!mounted.current || seq !== requestSeq.current) return;
      setEntry(next);
      setLookupError(false);
      const nextSetup = await setupRequest;
      if (!mounted.current || seq !== requestSeq.current) return;
      setSetup(nextSetup);
    } catch (e) {
      if (!mounted.current || seq !== requestSeq.current) return;
      console.error("Failed to resolve the pocket entry", e);
      setLookupError(true);
      setEntry(null);
      const nextSetup = await setupRequest;
      if (mounted.current && seq === requestSeq.current) setSetup(nextSetup);
    } finally {
      if (mounted.current && seq === requestSeq.current) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    mounted.current = true;
    // Load once when this tab becomes active (SettingsDialog only renders
    // the active tab, so mounting is the trigger).
    void loadEntry();
    return () => {
      mounted.current = false;
      requestSeq.current += 1;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A start takes up to half a minute: look again by itself until it is over.
  const starting = Boolean(setup?.starting);
  useEffect(() => {
    if (!starting) return;
    const timer = window.setTimeout(() => {
      if (mounted.current) void loadEntry();
    }, 3000);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [starting, setup]);

  const copyUrl = async () => {
    if (!entry?.url) return;
    try {
      await navigator.clipboard.writeText(entry.url);
      setMsg(settingsStrings.pocketCopySuccess);
    } catch (e) {
      console.error("Failed to copy the pocket URL", e);
      setMsg(settingsStrings.pocketCopyError);
    }
  };

  const switchEnabled = async (enabled: boolean) => {
    setBusy(true);
    setMsg("");
    try {
      const next = await setPocketEnabled(enabled);
      if (mounted.current) setSetup(next);
    } catch (e) {
      console.error("Failed to switch the pocket server", e);
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (mounted.current) await loadEntry();
  };

  const openLink = (url: string) => {
    open(url).catch((e) => {
      console.error("Failed to open a link", e);
      if (mounted.current) setMsg(settingsStrings.pocketOpenLinkError);
    });
  };

  const installBlock =
    setup && setup.app_install_url ? (
      <div style={{ ...panelStyle, marginTop: 14 }}>
        <div style={{ marginBottom: 8 }}>{settingsStrings.pocketInstallHeading}</div>
        <div style={{ color: "var(--cmux-text-dim)", marginBottom: 10 }}>
          {settingsStrings.pocketInstallBody}
        </div>
        <div
          data-testid="pocket-install-qr"
          style={{
            display: "flex",
            justifyContent: "center",
            background: "#fff",
            borderRadius: 6,
            padding: 12,
            maxWidth: 200,
          }}
          dangerouslySetInnerHTML={{ __html: setup.app_install_qr_svg }}
        />
      </div>
    ) : null;

  // Enabled, but the server is not up (or something failed): a way to try again.
  const needsRetry = Boolean(
    setup && setup.enabled && setup.bundle_present && !setup.managed && !setup.external,
  ) || Boolean(setup && setup.enabled && setup.error);
  const retryButton =
    setup && needsRetry ? (
      <button onClick={() => void switchEnabled(true)} disabled={busy || setup.starting} style={dialogButtonStyle}>
        {settingsStrings.pocketRetryButton}
      </button>
    ) : null;

  const stopButton =
    setup && setup.enabled ? (
      <button onClick={() => void switchEnabled(false)} disabled={busy} style={dialogButtonStyle}>
        {settingsStrings.pocketDisableButton}
      </button>
    ) : null;

  const setupBlock = (() => {
    if (!setup) return null;
    const hint = nextStepHint(setup);
    // Without a server the line above already says it cannot be used.
    const error = !setup.bundle_present && setup.error === "no_bundle" ? "" : errorText(setup.error);
    return (
      <>
        {!setup.bundle_present ? (
          <div style={{ color: "var(--cmux-text-dim)", marginBottom: 10 }}>
            {settingsStrings.pocketNoBundle}
          </div>
        ) : (
          !setup.enabled && (
            <div style={{ marginBottom: 10 }}>
              <button onClick={() => void switchEnabled(true)} disabled={busy} style={dialogButtonStyle}>
                {settingsStrings.pocketEnableButton}
              </button>
            </div>
          )
        )}
        {(busy || setup.starting) && (
          <div style={{ color: "var(--cmux-text-dim)", marginBottom: 10 }}>{settingsStrings.pocketBusy}</div>
        )}
        {setup.bundle_present && (
          <div data-testid="pocket-stages" style={{ marginBottom: 10 }}>
            <div style={{ marginBottom: 4 }}>{settingsStrings.pocketStagesHeading}</div>
            {STAGE_ORDER.map(({ key, label }) => (
              <div
                key={key}
                data-stage={setup.stages[key]}
                style={{
                  color: setup.stages[key] === "ok" ? "var(--cmux-text)" : "var(--cmux-text-dim)",
                }}
              >
                [{stageText(setup.stages[key])}] {label}
              </div>
            ))}
          </div>
        )}
        {setup.bundle_present && hint && (
          <div style={{ color: "var(--cmux-text-dim)", marginBottom: 10 }}>
            <div>{hint.text}</div>
            {hint.link && (
              <button
                onClick={() => openLink(hint.link!.url)}
                style={{ ...dialogButtonStyle, marginTop: 6 }}
              >
                {hint.link.label}
              </button>
            )}
          </div>
        )}
        {error && <div style={{ color: "var(--cmux-red)", marginBottom: 10 }}>{error}</div>}
        {error && setup.log_path && (
          <div style={{ color: "var(--cmux-text-dim)", marginBottom: 10, wordBreak: "break-all" }}>
            {settingsStrings.pocketLogNote}
            <div style={{ fontFamily: "var(--cmux-font-mono)", fontSize: 11 }}>{setup.log_path}</div>
          </div>
        )}
      </>
    );
  })();

  return (
    <div>
      <div style={sectionHeadingStyle}>{settingsStrings.pocketTabLabel}</div>
      <div
        style={{
          maxWidth: "min(900px, 100%)",
          fontSize: 11,
          lineHeight: 1.65,
          color: "var(--cmux-text-dim)",
          marginBottom: 14,
        }}
      >
        {settingsStrings.pocketDescription}
      </div>

      {loading && (
        <div style={{ fontSize: 12, color: "var(--cmux-text-dim)", marginBottom: 10 }}>
          {settingsStrings.pocketLoading}
        </div>
      )}
      {msg && (
        <div style={{ fontSize: 12, color: "var(--cmux-text-dim)", marginBottom: 10 }}>{msg}</div>
      )}

      {entry && entry.url ? (
        <>
          <div
            style={{
              display: "flex",
              justifyContent: "center",
              background: "#fff",
              borderRadius: 6,
              padding: 12,
              marginBottom: 12,
              maxWidth: 260,
            }}
            dangerouslySetInnerHTML={{ __html: entry.qr_svg }}
          />
          <div
            style={{
              fontFamily: "var(--cmux-font-mono)",
              fontSize: 11,
              lineHeight: 1.45,
              wordBreak: "break-all",
              color: "var(--cmux-text)",
              background: "color-mix(in srgb, var(--cmux-text) 10%, transparent)",
              border: "1px solid var(--cmux-border)",
              borderRadius: 6,
              padding: 10,
              marginBottom: 10,
            }}
          >
            {entry.url}
          </div>
          {!entry.reachable && (
            <div
              style={{
                fontSize: 11,
                lineHeight: 1.65,
                color: "var(--cmux-red)",
                marginBottom: 10,
              }}
            >
              {settingsStrings.pocketUnreachableNote}
            </div>
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={copyUrl} style={dialogButtonStyle}>
              {settingsStrings.pocketCopyButton}
            </button>
            <button onClick={loadEntry} style={dialogButtonStyle}>
              {settingsStrings.pocketRefreshButton}
            </button>
            {retryButton}
            {stopButton}
          </div>
          {/* The QR leads nowhere right now: show which step is missing, and the button when it is off. */}
          {setupBlock && setup && (setup.error || setup.starting || !entry.reachable) ? (
            <div style={{ ...panelStyle, marginTop: 14 }}>{setupBlock}</div>
          ) : null}
          {installBlock}
        </>
      ) : !loading && lookupError ? (
        <div
          style={{
            border: "1px solid var(--cmux-border)",
            borderRadius: 6,
            padding: 12,
            fontSize: 12,
            lineHeight: 1.65,
            color: "var(--cmux-text)",
          }}
        >
          <div style={{ marginBottom: 8 }}>{settingsStrings.pocketEntryError}</div>
          <div style={{ color: "var(--cmux-text-dim)", marginBottom: 10 }}>
            {settingsStrings.pocketEntryErrorBody}
          </div>
          {setupBlock}
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={loadEntry} style={dialogButtonStyle}>
              {settingsStrings.pocketRefreshButton}
            </button>
            {retryButton}
            {stopButton}
          </div>
        </div>
      ) : (
        !loading && (
          <>
            <div style={panelStyle}>
              <div style={{ marginBottom: 8 }}>{settingsStrings.pocketMissingHeading}</div>
              {setupBlock ?? (
                <div style={{ color: "var(--cmux-text-dim)", marginBottom: 10 }}>
                  {settingsStrings.pocketMissingBody}
                </div>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button onClick={loadEntry} disabled={busy} style={dialogButtonStyle}>
                  {settingsStrings.pocketRefreshButton}
                </button>
                {retryButton}
                {stopButton}
              </div>
            </div>
            {installBlock}
          </>
        )
      )}
    </div>
  );
}
