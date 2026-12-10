import { useEffect, useRef, useState } from "react";
import { getPocketEntry, type PocketEntry } from "../../../lib/ipc";
import { settingsStrings } from "../settingsStrings";
import { dialogButtonStyle, sectionHeadingStyle } from "../tabStyles";

export function PocketTab() {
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
    try {
      const next = await getPocketEntry();
      if (!mounted.current || seq !== requestSeq.current) return;
      setEntry(next);
      setLookupError(false);
    } catch (e) {
      if (!mounted.current || seq !== requestSeq.current) return;
      console.error("Failed to resolve the pocket entry", e);
      setLookupError(true);
      setEntry(null);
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
          </div>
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
          <button onClick={loadEntry} style={dialogButtonStyle}>
            {settingsStrings.pocketRefreshButton}
          </button>
        </div>
      ) : (
        !loading && (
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
            <div style={{ marginBottom: 8 }}>{settingsStrings.pocketMissingHeading}</div>
            <div style={{ color: "var(--cmux-text-dim)", marginBottom: 10 }}>
              {settingsStrings.pocketMissingBody}
            </div>
            <button onClick={loadEntry} style={dialogButtonStyle}>
              {settingsStrings.pocketRefreshButton}
            </button>
          </div>
        )
      )}
    </div>
  );
}
