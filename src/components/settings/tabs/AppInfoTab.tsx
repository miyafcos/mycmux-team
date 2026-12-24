import { useEffect, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import bundledFontLicense from "../../../assets/fonts/OFL.txt?raw";
// C3f1 step 10 (DESIGN-C3 §8.3): bundled into the page, and so into the exe, like the font licence.
import thirdPartyNotices from "../../../../THIRD_PARTY_NOTICES.md?raw";
import { trialUpdateFixture } from "../../../lib/agentWireProduct";
import { runUpdateCheck, type UpdatePhase } from "../../../lib/forcedAutoUpdater";
import { hasWindowRole, useWindowRole } from "../../../lib/windowContext";
import { useSettingsStore } from "../../../stores/settingsStore";
import { useToastStore } from "../../../stores/toastStore";
import { useUpdateAvailabilityStore } from "../../../stores/updateAvailabilityStore";
import { FeedbackDestinationSection } from "../../feedback/FeedbackDestinationSection";
import { UpdateConfirmation } from "../../layout/UpdateConfirmation";
import { appInfoSettingsStrings, notificationSettingsStrings } from "../settingsStrings";
import { checkboxLabelStyle, dialogButtonStyle, dividerStyle, sectionHeadingStyle } from "../tabStyles";
import { CodexAppServerSection } from "./CodexAppServerSection";
import { DshAcpSection } from "./DshAcpSection";

type UpdateStatus = "idle" | "checking" | "latest" | "available" | "downloading" | "ready" | "error";

function toSettingsUpdateStatus(phase: UpdatePhase): UpdateStatus {
  return phase === "skipped" ? "latest" : phase;
}

export function AppInfoTab() {
  const hasRole = useWindowRole();
  const updating = useUpdateAvailabilityStore((state) => state.state === "installing" || state.state === "restarting");
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("idle");
  const [updateMsg, setUpdateMsg] = useState<string>("");
  const [currentVersion, setCurrentVersion] = useState<string>(appInfoSettingsStrings.loadingVersion);
  const [testProfile, setTestProfile] = useState<string | null | undefined>(undefined);
  const [devTrialsOpen, setDevTrialsOpen] = useState(false);
  const [devTrialsLoaded, setDevTrialsLoaded] = useState(false);
  const terminalProgressDiagnosticsEnabled = useSettingsStore((s) => s.terminalProgressDiagnosticsEnabled);
  const setTerminalProgressDiagnosticsEnabled = useSettingsStore((s) => s.setTerminalProgressDiagnosticsEnabled);

  useEffect(() => {
    let cancelled = false;

    getVersion()
      .then((version) => {
        if (!cancelled) {
          setCurrentVersion(`v${version}`);
        }
      })
      .catch((e) => {
        console.error("Failed to load app version", e);
        if (!cancelled) {
          setCurrentVersion(appInfoSettingsStrings.unknownVersion);
        }
      });
    void invoke<string | null>("get_test_profile").then(profile => {
      // This state gates only the update controls. The isolated fixture is attested by Rust.
      setTestProfile(import.meta.env.VITE_E2E === "1" && trialUpdateFixture(profile) ? null : profile);
    }).catch(() => {});

    return () => {
      cancelled = true;
    };
  }, []);

  const handleCheckUpdate = async () => {
    if (!hasWindowRole() || testProfile !== null) return;
    await runUpdateCheck({
      source: "manual",
      onStatus: (status) => {
        setUpdateStatus(toSettingsUpdateStatus(status.phase));
        setUpdateMsg(status.message);
        if (status.phase === "error") {
          useToastStore.getState().pushToast(appInfoSettingsStrings.updateCheckFailedToast, "error");
        }
      },
    });
  };

  const checking = updateStatus === "checking" || updating;
  // Multi-window (Phase 3a): the updater relaunches the whole process after
  // installing, so it follows the reactive, exclusive window role.
  const canCheckForUpdates = hasRole && testProfile === null;

  return (
    <div>
      <div style={sectionHeadingStyle}>{appInfoSettingsStrings.heading}</div>
      <div style={{ fontSize: 12, color: "var(--cmux-text)", marginBottom: 14 }}>
        {appInfoSettingsStrings.currentVersion(currentVersion)}
      </div>

      {!canCheckForUpdates && (
        <div style={{ fontSize: 11, color: "var(--cmux-text-dim)" }}>
          {testProfile ? appInfoSettingsStrings.disabledInTestMode : appInfoSettingsStrings.mainWindowOnly}
        </div>
      )}

      {canCheckForUpdates && (
        <button
          onClick={handleCheckUpdate}
          disabled={checking}
          style={{
            ...dialogButtonStyle,
            opacity: checking ? 0.5 : 1,
            cursor: checking ? "wait" : "pointer",
          }}
        >
          {appInfoSettingsStrings.checkUpdatesButton}
        </button>
      )}
      {updateMsg && (
        <div
          style={{
            marginTop: 8,
            fontSize: 11,
            color: updateStatus === "error" ? "var(--cmux-red)" : "var(--cmux-text-dim)",
          }}
        >
          {updateMsg}
        </div>
      )}

      {canCheckForUpdates && (
        <div style={{ marginTop: 12 }}>
          <UpdateConfirmation />
        </div>
      )}

      <FeedbackDestinationSection />

      <section style={{ marginTop: 20 }}>
        <div style={sectionHeadingStyle}>{appInfoSettingsStrings.fontLicenseHeading}</div>
        <details style={{ fontSize: 12, color: "var(--cmux-text)" }}>
          <summary style={{ cursor: "pointer" }}>
            {appInfoSettingsStrings.fontLicenseSummary}
          </summary>
          <pre
            style={{
              maxHeight: 240,
              overflow: "auto",
              marginTop: 12,
              padding: 12,
              border: "1px solid var(--cmux-border)",
              borderRadius: 6,
              background: "var(--cmux-bg)",
              fontFamily: "var(--cmux-font-mono)",
              fontSize: 11,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
            }}
          >
            {bundledFontLicense}
          </pre>
        </details>
      </section>

      <section style={{ marginTop: 20 }}>
        <div style={sectionHeadingStyle}>{appInfoSettingsStrings.thirdPartyHeading}</div>
        <details style={{ fontSize: 12, color: "var(--cmux-text)" }}>
          <summary style={{ cursor: "pointer" }}>
            {appInfoSettingsStrings.thirdPartySummary}
          </summary>
          <pre
            style={{
              maxHeight: 240,
              overflow: "auto",
              marginTop: 12,
              padding: 12,
              border: "1px solid var(--cmux-border)",
              borderRadius: 6,
              background: "var(--cmux-bg)",
              fontFamily: "var(--cmux-font-mono)",
              fontSize: 11,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
            }}
          >
            {thirdPartyNotices}
          </pre>
        </details>
      </section>

      <div style={dividerStyle} />
      <section>
        <details
          open={devTrialsOpen}
          onToggle={(event) => {
            const nextOpen = event.currentTarget.open;
            setDevTrialsOpen(nextOpen);
            if (nextOpen) setDevTrialsLoaded(true);
          }}
          style={{ fontSize: 12, color: "var(--cmux-text)" }}
        >
          <summary style={{ cursor: "pointer", fontWeight: 700 }}>
            {appInfoSettingsStrings.devTrialsSummary}
          </summary>
          {devTrialsLoaded && (
            <div hidden={!devTrialsOpen} style={{ marginTop: 12 }}>
              <div style={{ color: "var(--cmux-text-dim)", fontSize: 11, lineHeight: 1.6, marginBottom: 10 }}>
                {appInfoSettingsStrings.devTrialsHint}
              </div>
              <label style={checkboxLabelStyle}>
                <input
                  type="checkbox"
                  checked={terminalProgressDiagnosticsEnabled}
                  onChange={(e) => setTerminalProgressDiagnosticsEnabled(e.target.checked)}
                />
                <span>{notificationSettingsStrings.terminalProgressDiagnosticsLabel}</span>
              </label>
              <div style={{ color: "var(--cmux-text-dim)", fontSize: 11, lineHeight: 1.6, marginTop: 4 }}>
                {notificationSettingsStrings.terminalProgressDiagnosticsHint}
              </div>
              <CodexAppServerSection />
              <DshAcpSection />
            </div>
          )}
        </details>
      </section>
    </div>
  );
}
