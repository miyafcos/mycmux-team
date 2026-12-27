import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { capturePaneFocusReturn } from "../../lib/focusController";
import { listen } from "@tauri-apps/api/event";
import {
  loadWebPanePresets,
  startWebPaneSignin,
  WEB_PANE_SIGNIN_EVENT,
  WEB_PANE_URL_EVENT,
  type WebPaneSigninEvent,
  type WebPaneUrlEvent,
} from "./webPaneApi";
import { webPaneStrings } from "./webPaneStrings";
import { useOperatorFocusNoticeStore } from "../../lib/operatorFocusRequest";

interface WebPaneStatusBarProps {
  tabId: string;
  presetId: string;
}

type SigninState = "idle" | "running" | "reopening";

/**
 * The bar above a web pane. It stays out of the way once the service is signed
 * in -- the old banner was unconditional, so it read as "log in again" on every
 * launch even when nothing was wrong.
 */
export default function WebPaneStatusBar({ tabId, presetId }: WebPaneStatusBarProps) {
  const focusRefusal = useOperatorFocusNoticeStore(({ notices }) => (
    presetId === "browser" ? notices.get(tabId) : undefined
  ));
  const shortcutWaiting = useOperatorFocusNoticeStore(({ waitingShortcuts }) => waitingShortcuts.has(tabId));
  const [label, setLabel] = useState(presetId);
  // null until the pane reports its first navigation: an unknown state is not a
  // reason to tell the operator anything.
  const [signedOut, setSignedOut] = useState<boolean | null>(null);
  const [signin, setSignin] = useState<SigninState>("idle");
  const [error, setError] = useState<string | null>(null);
  const signinButtonRef = useRef<HTMLButtonElement>(null);
  const signinFocusReturnRef = useRef<{ button: HTMLButtonElement; restore: ReturnType<typeof capturePaneFocusReturn> } | null>(null);
  const rememberSigninFocus = () => {
    const button = signinButtonRef.current;
    if (button && button.ownerDocument.activeElement === button) {
      signinFocusReturnRef.current?.restore.cancel();
      signinFocusReturnRef.current = { button, restore: capturePaneFocusReturn(
        button, null) };
    }
  };
  useEffect(() => () => signinFocusReturnRef.current?.restore.cancel(), []);
  useLayoutEffect(() => {
    const pending = signinFocusReturnRef.current;
    if (pending && !pending.button.isConnected) {
      pending.restore(pending.button);
      signinFocusReturnRef.current = null;
    }
  }, [signin, signedOut, error]);

  useEffect(() => {
    let cancelled = false;
    void loadWebPanePresets()
      .then((presets) => {
        if (cancelled) return;
        setLabel(presets.find((preset) => preset.id === presetId)?.label ?? presetId);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [presetId]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen<WebPaneUrlEvent>(WEB_PANE_URL_EVENT, (event) => {
      if (event.payload.tabId !== tabId) return;
      setSignedOut(event.payload.signedOut);
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      unlisten?.();
      cancelled = true;
    };
  }, [tabId]);

  useEffect(() => {
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void listen<WebPaneSigninEvent>(WEB_PANE_SIGNIN_EVENT, (event) => {
      const { tabIds, state, error: reported } = event.payload;
      if (!tabIds.includes(tabId)) return;
      if (state === "running") {
        setSignin("running");
        setError(null);
        return;
      }
      setSignin(state === "failed" ? "idle" : "reopening");
      if (reported) setError(reported);
      // The pane comes back through the controller's reconcile, and the next
      // navigation replaces this with the real state.
      setSignedOut(null);
    }).then((cleanup) => {
      if (cancelled) cleanup();
      else unlisten = cleanup;
    });
    return () => {
      unlisten?.();
      cancelled = true;
    };
  }, [tabId]);

  const onSignIn = () => {
    rememberSigninFocus();
    setError(null);
    setSignin("running");
    void startWebPaneSignin(presetId).catch((reason: unknown) => {
      setSignin("idle");
      setError(reason instanceof Error ? reason.message : String(reason));
    });
  };

  const message = signin === "running"
    ? webPaneStrings.signInRunning(label)
    : signin === "reopening"
      ? webPaneStrings.reopening
      : signedOut
        ? webPaneStrings.signedOut(label)
        : null;

  const notice = (kind: string, text: string) => (
    <div data-web-pane-notice={kind} role="status" title={text} style={{
      flexShrink: 0, padding: "5px 8px", fontSize: "var(--cmux-text-12)",
      color: "var(--cmux-text)", background: "var(--cmux-surface)",
      borderBottom: "1px solid var(--cmux-border)",
      whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
    }}>
      {text}
    </div>
  );
  const notices = <>
    {focusRefusal && notice(focusRefusal, webPaneStrings.operatorFocus[focusRefusal])}
    {shortcutWaiting && notice("shortcut-waiting", webPaneStrings.shortcutWaiting)}
  </>;
  if (!message && !error) return notices;

  const signinBanner = (
    <div
      data-web-pane-status-bar="true"
      data-web-pane-signed-out={signedOut ? "true" : undefined}
      style={{
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "5px 8px",
        borderBottom: "1px solid var(--cmux-border)",
        color: error ? "var(--cmux-red)" : "var(--cmux-text-secondary)",
        background: "var(--cmux-surface)",
        fontSize: "var(--cmux-text-11)",
      }}
    >
      <span>{error ? `${webPaneStrings.signInFailed}: ${error}` : message}</span>
      {signedOut && signin === "idle" && (
        <>
          <button
            ref={signinButtonRef}
            type="button"
            onFocus={rememberSigninFocus}
            onClick={onSignIn}
            style={{
              flexShrink: 0,
              padding: "1px 8px",
              fontSize: "var(--cmux-text-11)",
              color: "var(--cmux-text)",
              background: "var(--cmux-bg)",
              border: "1px solid var(--cmux-border)",
              borderRadius: 4,
              cursor: "pointer",
            }}
          >
            {webPaneStrings.signInButton}
          </button>
          <span style={{ opacity: 0.75 }}>{webPaneStrings.signInHint}</span>
        </>
      )}
    </div>
  );
  return <>{notices}{signinBanner}</>;
}
