import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-shell";
import {
  getPocketEntry,
  getPocketSetup,
  openWithDefault,
  retryPocketSettings,
  setPocketEnabled,
  type PocketEntry,
  type PocketSetup,
  type PocketStage,
  type PocketStages,
} from "../../../lib/ipc";
import { isMacPlatform } from "../../../lib/keybindings";
import { windowLabel } from "../../../lib/windowContext";
import { settingsStrings } from "../settingsStrings";
import { SettingCard, SettingRow, SettingScreenName, SettingSwitch } from "../SettingControls";
import { dialogButtonStyle } from "../tabStyles";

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

async function openTailscale() {
  if (isMacPlatform()) return openWithDefault("/Applications/Tailscale.app");
  try {
    await openWithDefault("C:\\Program Files\\Tailscale\\tailscale-ipn.exe");
  } catch {
    await openWithDefault("C:\\Program Files (x86)\\Tailscale\\tailscale-ipn.exe");
  }
}

/** What to do about the first step that is not done yet. */
function nextStepHint(setup: PocketSetup): {
  text: string;
  link?: { label: string; open: () => Promise<void> };
  retry?: boolean;
} | null {
  const s = setup.stages;
  if (s.tailscale_installed === "todo") {
    return {
      text: settingsStrings.pocketHintInstall,
      link: { label: settingsStrings.pocketHintInstallLink, open: () => open(TAILSCALE_DOWNLOAD_URL) },
    };
  }
  if (s.tailscale_login === "todo") {
    return {
      text: settingsStrings.pocketHintLogin,
      link: { label: settingsStrings.pocketHintLoginLink, open: openTailscale },
    };
  }
  if (s.https_certificate === "todo") {
    return {
      text: settingsStrings.pocketHintHttps,
      link: { label: settingsStrings.pocketHintHttpsLink, open: () => open(TAILSCALE_HTTPS_ADMIN_URL) },
    };
  }
  if (s.server === "todo") {
    return setup.managed || setup.external
      ? { text: settingsStrings.pocketHintServerChecking }
      : { text: settingsStrings.pocketHintServerRetrying, retry: true };
  }
  if (s.published === "todo") return { text: settingsStrings.pocketHintPublish };
  return null;
}

function exposedToInternet(setup: PocketSetup | null): boolean {
  return setup?.error === "funnel_stopped" || setup?.error === "funnel_external";
}

function hasSettingsIssue(setup: PocketSetup | null): boolean {
  return !!setup && ["settings_retrying", "settings_unreadable", "disable_failed", "cleanup_failed"].includes(setup.error);
}

function errorText(code: string): string {
  if (!code) return "";
  const known = settingsStrings.pocketErrors as Record<string, string>;
  return known[code] ?? settingsStrings.pocketUnknownError;
}

const smallButton = {
  ...dialogButtonStyle, padding: "3px 9px", fontSize: "var(--cmux-text-13)", fontFamily: "inherit", whiteSpace: "nowrap",
} as const;
const noteStyle = { fontSize: "var(--cmux-text-12)", color: "var(--cmux-text-secondary)", overflowWrap: "anywhere" } as const;
const alertStyle = { fontSize: "var(--cmux-text-12)", color: "var(--cmux-red)", overflowWrap: "anywhere" } as const;
const pathStyle = { ...noteStyle, fontFamily: "var(--cmux-font-mono)", wordBreak: "break-all", minWidth: 0 } as const;
const statusStyle = { ...noteStyle, padding: "8px 16px", borderTop: "1px solid var(--cmux-border-hairline)" } as const;

/** A QR code on white, and what it is for beside it. */
function QrBlock({ svg, size, title, note, testId, children }: {
  svg: string; size: number; title: string; note: string; testId?: string; children?: ReactNode;
}) {
  return (
    <div data-testid={testId} style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", gap: 14, minWidth: 0 }}>
      <div className="cmux-set-qr" style={{ width: size, height: size }} dangerouslySetInnerHTML={{ __html: svg }} />
      <div style={{ minWidth: 0, maxWidth: 320 }}>
        <div className="cmux-set-name">{title}</div>
        <div style={noteStyle}>{note}</div>
        {children}
      </div>
    </div>
  );
}

export function PocketTab() {
  const [setup, setSetup] = useState<PocketSetup | null>(null);
  const [busy, setBusy] = useState(false);
  const [failedSwitch, setFailedSwitch] = useState<boolean | null>(null);
  const [entry, setEntry] = useState<PocketEntry | null>(null);
  const [loading, setLoading] = useState(true);
  const [lookupError, setLookupError] = useState(false);
  const [msg, setMsg] = useState("");
  const requestSeq = useRef(0);
  const mounted = useRef(false);
  const pending = useRef(false);
  const exposed = exposedToInternet(setup);
  const settingsIssue = hasSettingsIssue(setup);

  const loadEntry = useCallback(async (changedSetup?: PocketSetup) => {
    const seq = ++requestSeq.current;
    const current = () => mounted.current && seq === requestSeq.current;
    pending.current = true;
    setLoading(true);
    setMsg("");
    // Check first: a previous QR can still point at a newly public server.
    let nextSetup: PocketSetup | null = null;
    try {
      nextSetup = changedSetup ?? (await getPocketSetup()) ?? null;
    } catch (e) {
      console.error("Failed to read the pocket setup", e);
    }
    if (!current()) return;
    try {
      if (
        exposedToInternet(nextSetup) || hasSettingsIssue(nextSetup)
        || (nextSetup?.starting && nextSetup.stages.server !== "ok")
      ) {
        setEntry(null);
      } else {
        const next = await getPocketEntry();
        if (!current()) return;
        setEntry(next);
      }
      setLookupError(false);
    } catch (e) {
      if (!current()) return;
      console.error("Failed to resolve the pocket entry", e);
      setLookupError(true);
      setEntry(null);
    } finally {
      if (current()) {
        // Keep Funnel warnings, settings issues and failed saves until a successful read.
        setSetup(previous => nextSetup ?? previous);
        if (nextSetup && nextSetup.error !== "settings_failed") {
          setFailedSwitch(target => target === nextSetup?.enabled ? null : target);
        }
        pending.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const label = windowLabel();
    const refresh = () => {
      if (mounted.current) void loadEntry();
    };
    const unlistenFunnel = listen("mycmux://pocket-funnel", refresh).catch(() => undefined);
    const unlistenChange = listen<string>("mycmux://pocket-changed", ({ payload }) => {
      // The caller already gets the result, including any failed save.
      if (payload !== label) refresh();
    }).catch(() => undefined);
    // Start the initial read after subscribing so a change cannot slip past it.
    void unlistenChange.then(refresh);
    return () => {
      mounted.current = false;
      requestSeq.current += 1;
      void unlistenFunnel.then(stop => stop?.());
      void unlistenChange.then(stop => stop?.());
    };
  }, [loadEntry]);

  // A routine health check also holds the server's transition lock.
  const preparing = settingsIssue
    ? setup?.error === "settings_retrying"
    : setup?.starting && (setup.stages.server !== "ok" || setup.stages.published !== "ok");
  const interval = exposed ? 10000 : preparing ? 3000 : 0;
  useEffect(() => {
    if (!interval || busy) return;
    const timer = window.setInterval(() => {
      if (mounted.current && !pending.current) void loadEntry();
    }, interval);
    return () => window.clearInterval(timer);
  }, [interval, busy, loadEntry]);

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

  const changeSetup = async (change: () => Promise<PocketSetup>, requested: boolean | null = null) => {
    const seq = ++requestSeq.current;
    setBusy(true);
    setMsg("");
    let next: PocketSetup | undefined;
    try {
      next = await change();
    } catch (e) {
      console.error("Failed to update the pocket setup", e);
    }
    if (!mounted.current) return;
    // A newer Funnel warning or a switch in another window wins.
    const current = seq === requestSeq.current;
    if (current) setFailedSwitch(!next || next.error === "settings_failed" ? requested : null);
    await loadEntry(current ? next : undefined);
    if (mounted.current) setBusy(false);
  };

  const switchEnabled = (enabled: boolean) => changeSetup(() => setPocketEnabled(enabled), enabled);

  const openLink = (action: () => Promise<void>) => {
    setMsg("");
    action().catch(() => {
      if (mounted.current) setMsg(action === openTailscale
        ? settingsStrings.pocketOpenTailscaleError : settingsStrings.pocketOpenLinkError);
    });
  };

  const refreshButton = (
    <button type="button" onClick={() => void loadEntry()} disabled={busy} style={smallButton}>
      {settingsStrings.pocketRefreshButton}
    </button>
  );

  // An unknown or unsaved switch cannot safely be toggled back on.
  if (setup && settingsIssue) {
    const waiting = setup.error === "settings_retrying";
    const note = (
      <span role={waiting ? "status" : "alert"} style={waiting ? noteStyle : alertStyle}>
        {errorText(setup.error)}
      </span>
    );
    return (
      <div style={{ minWidth: 0 }}>
        <SettingScreenName>{settingsStrings.pocketTabLabel}</SettingScreenName>
        <SettingCard>
          <SettingRow name={settingsStrings.pocketTabLabel} note={note}>
            {setup.error === "settings_unreadable" && (
              <button type="button" onClick={() => void changeSetup(retryPocketSettings)} disabled={busy} style={smallButton}>
                {settingsStrings.pocketRetryButton}
              </button>
            )}
            <button type="button" onClick={() => void switchEnabled(false)} disabled={busy} style={smallButton}>
              {settingsStrings.pocketDisableButton}
            </button>
          </SettingRow>
        </SettingCard>
      </div>
    );
  }

  const on = Boolean(setup?.enabled);
  const noServer = Boolean(setup && !setup.bundle_present);
  const url = !loading && !exposed ? entry?.url : "";
  const hint = setup && on && !noServer ? nextStepHint(setup) : null;
  const code = !exposed && failedSwitch !== null ? "settings_failed" : setup?.error;
  const error = code && (!noServer || exposed) ? errorText(code) : "";
  // A failed stop leaves "enabled" on disk but no running server. A failed
  // publication, on the other hand, can leave a managed process running.
  const retryOff = code === "settings_failed" && (failedSwitch === null
    ? on && !setup?.managed && !setup?.external
    : !failedSwitch);
  const needsRetry = code === "settings_failed" || (on && Boolean(error || hint?.retry));
  const retryButton =
    setup && !noServer && needsRetry ? (
      <button type="button" onClick={() => void switchEnabled(!retryOff)} disabled={busy || preparing} style={smallButton}>
        {settingsStrings.pocketRetryButton}
      </button>
    ) : null;
  // A QR that answers needs no next step.
  const showNext = !exposed && !error && on && !noServer && Boolean(hint)
    && !(entry?.url && entry.reachable && !preparing);
  // Someone who never turned it on is not told that the lookup failed.
  const showLookupError = !loading && !exposed && lookupError && !error && !showNext && !noServer
    && (!setup || setup.enabled || setup.external);
  const showMissing = !loading && !exposed && !lookupError && !entry?.url
    && (!setup || (on && !noServer && !showNext && !error));

  const linkError = showNext && (msg === settingsStrings.pocketOpenLinkError || msg === settingsStrings.pocketOpenTailscaleError);
  const stagesRow = setup && !noServer && on && (
    <SettingRow name={settingsStrings.pocketStagesHeading}>
      <div data-testid="pocket-stages" style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: "4px 16px" }}>
        {STAGE_ORDER.map(({ key, label }) => {
          const stage = exposed && key === "published" && setup.stages[key] === "ok" ? "todo" : setup.stages[key];
          return (
            <span key={key} data-stage={stage} title={stageText(stage)}
              style={{ color: stage === "todo" ? "var(--cmux-text)" : "var(--cmux-text-secondary)",
                fontWeight: stage === "todo" ? 700 : 400, opacity: stage === "waiting" ? 0.6 : 1 }}>
              {stage === "ok" ? `✓ ${label}` : label}
            </span>
          );
        })}
      </div>
    </SettingRow>
  );

  return (
    <div style={{ minWidth: 0 }}>
      <SettingScreenName>{settingsStrings.pocketTabLabel}</SettingScreenName>
      <SettingCard>
        <SettingRow name={settingsStrings.pocketTabLabel}
          note={noServer ? settingsStrings.pocketNoBundle : settingsStrings.pocketDescription}>
          {setup && !loading && !on && !url && !exposed && !error && !showLookupError && refreshButton}
          {setup && (
            <SettingSwitch label={settingsStrings.pocketTabLabel} checked={on} disabled={busy || noServer}
              onChange={(enabled) => void switchEnabled(enabled)} />
          )}
        </SettingRow>
        {loading && (
          <div role="status" style={statusStyle}>
            {settingsStrings.pocketLoading}
            {entry?.url && refreshButton}
          </div>
        )}
        {msg && !linkError && <div role="status" style={statusStyle}>{msg}</div>}
        {(busy || preparing) && !exposed && <div role="status" style={statusStyle}>{settingsStrings.pocketBusy}</div>}
        {exposed && <SettingRow name={null} note={<span role="alert" style={alertStyle}>{error}</span>}>{refreshButton}</SettingRow>}
        {stagesRow}
        {error && !exposed && (
          <>
            <SettingRow name={retryOff ? settingsStrings.pocketOffFailedName : settingsStrings.pocketFailName}
              note={<span role="alert" style={alertStyle}>{error}{retryOff && settingsStrings.pocketOffWarning}</span>}>
              {retryButton}
              {!loading && !url && refreshButton}
            </SettingRow>
            {setup?.log_path && (
              <SettingRow name={settingsStrings.pocketLogNote}>
                <span style={pathStyle}>{setup.log_path}</span>
              </SettingRow>
            )}
          </>
        )}
        {showNext && (
          <SettingRow name={settingsStrings.pocketNextName} note={hint?.text}>
            {hint?.link && (
              <button type="button" onClick={() => openLink(hint.link!.open)} style={smallButton}>
                {hint.link.label}
              </button>
            )}
            {retryButton}
            {!loading && refreshButton}
          </SettingRow>
        )}
        {linkError && <div role="alert" style={{ ...statusStyle, ...alertStyle }}>{msg}</div>}
        {showLookupError && (
          <SettingRow name={settingsStrings.pocketEntryError} note={settingsStrings.pocketEntryErrorBody}>
            {refreshButton}
          </SettingRow>
        )}
        {showMissing && (
          <SettingRow name={settingsStrings.pocketMissingHeading} note={settingsStrings.pocketMissingBody}>
            {refreshButton}
          </SettingRow>
        )}
        {!loading && !exposed && !lookupError && (url || setup?.app_install_url) && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: "14px 40px", padding: "15px 16px 16px", borderTop: "1px solid var(--cmux-border-hairline)" }}>
            {url && entry && (
              <QrBlock svg={entry.qr_svg} size={148} title={settingsStrings.pocketScanHeading} note={settingsStrings.pocketScanBody}>
                <div style={{ ...pathStyle, marginTop: 7 }}>{url}</div>
                {!entry.reachable && !showNext && !error && <div style={{ ...alertStyle, marginTop: 7 }}>{settingsStrings.pocketUnreachableNote}</div>}
                <div style={{ display: "flex", flexWrap: "wrap", gap: 7, marginTop: 9 }}>
                  <button type="button" onClick={copyUrl} style={smallButton}>{settingsStrings.pocketCopyButton}</button>
                  {!showNext && refreshButton}
                </div>
              </QrBlock>
            )}
            {setup?.app_install_url && (
              <QrBlock testId="pocket-install-qr" svg={setup.app_install_qr_svg} size={104}
                title={settingsStrings.pocketInstallHeading} note={settingsStrings.pocketInstallBody} />
            )}
          </div>
        )}
      </SettingCard>
    </div>
  );
}
