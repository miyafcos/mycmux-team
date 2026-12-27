import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import bundledFontLicense from "../../../assets/fonts/OFL.txt?raw";
// C3f1 step 10 (DESIGN-C3 §8.3): bundled into the page, and so into the exe, like the font licence.
import thirdPartyNotices from "../../../../THIRD_PARTY_NOTICES.md?raw";
import { trialUpdateFixture } from "../../../lib/agentWireProduct";
import { releaseNotes, useReleaseNotesRequested } from "../../../lib/releaseNotes";
import { requestUpdateCheck, useLastUpdateCheck } from "../../../lib/updateAvailabilityScheduler";
import { hasWindowRole, useWindowRole } from "../../../lib/windowContext";
import { useSettingsStore } from "../../../stores/settingsStore";
import { useUpdateAvailabilityStore } from "../../../stores/updateAvailabilityStore";
import { FeedbackDestinationSection } from "../../feedback/FeedbackDestinationSection";
import { UpdateConfirmation } from "../../layout/UpdateConfirmation";
import { updateStrings } from "../../layout/updateStrings";
import { appInfoSettingsStrings, notificationSettingsStrings } from "../settingsStrings";
import { SettingCard, SettingDetail, SettingOpener, SettingRow, SettingScreenName } from "../SettingControls";
import { checkboxLabelStyle, dialogButtonStyle } from "../tabStyles";
import { CodexAppServerSection } from "./CodexAppServerSection";
import { DshAcpSection } from "./DshAcpSection";

// The bundled introduction refers to the old name of the font row.
const softwareNotices = thirdPartyNotices.replace(
  "「同梱フォントのライセンス」", `「${appInfoSettingsStrings.fontLicenseHeading}」`,
);

const smallButton: CSSProperties = {
  ...dialogButtonStyle, padding: "3px 9px", fontSize: "var(--cmux-text-13)", fontFamily: "inherit", whiteSpace: "nowrap",
};
const licenseStyle: CSSProperties = {
  maxHeight: 240, overflow: "auto", margin: 0, padding: "10px 16px", fontFamily: "var(--cmux-font-mono)",
  fontSize: "var(--cmux-text-12)", lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere",
};

function formatCheckedAt(time: number): string {
  const date = new Date(time);
  const day = date.toDateString() === new Date().toDateString()
    ? appInfoSettingsStrings.today : `${date.getMonth() + 1}/${date.getDate()}`;
  return appInfoSettingsStrings.checkedAt(`${day} ${date.getHours()}:${String(date.getMinutes()).padStart(2, "0")}`);
}

/** A row that says only its name until "▼" opens what is under it. */
function OpenRow({ id, name, note, label, open, onToggle, children }: {
  id: string; name: string; note?: string; label: string; open: boolean; onToggle: () => void; children: ReactNode;
}) {
  return (
    <>
      <SettingRow name={name} note={note}>
        <SettingOpener open={open} controls={id} onToggle={onToggle}>{label}</SettingOpener>
      </SettingRow>
      {open && <SettingDetail id={id}>{children}</SettingDetail>}
    </>
  );
}

export function AppInfoTab() {
  const hasRole = useWindowRole();
  const updating = useUpdateAvailabilityStore((state) => state.state === "installing" || state.state === "restarting");
  const [manualCheck, setManualCheck] = useState(false);
  const lastCheck = useLastUpdateCheck((state) => state.last);
  const [currentVersion, setCurrentVersion] = useState<string>(appInfoSettingsStrings.loadingVersion);
  const [testProfile, setTestProfile] = useState<string | null | undefined>(undefined);
  const hasUpdate = useUpdateAvailabilityStore((state) => state.state !== "none");
  const showChanges = useReleaseNotesRequested();
  const [opened, setOpened] = useState<"changes" | "fonts" | "software" | null>(showChanges ? "changes" : null);
  const [devTrialsOpen, setDevTrialsOpen] = useState(false);
  const [devTrialsLoaded, setDevTrialsLoaded] = useState(false);
  const terminalProgressDiagnosticsEnabled = useSettingsStore((s) => s.terminalProgressDiagnosticsEnabled);
  const setTerminalProgressDiagnosticsEnabled = useSettingsStore((s) => s.setTerminalProgressDiagnosticsEnabled);

  useEffect(() => {
    if (!showChanges) return;
    setOpened("changes");
    useReleaseNotesRequested.setState(false);
  }, [showChanges]);

  useEffect(() => {
    let cancelled = false;

    getVersion()
      .then((version) => {
        if (!cancelled) {
          setCurrentVersion(version);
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
    if (manualCheck || updating) return;
    setManualCheck(true);
    try {
      await requestUpdateCheck("manual");
    } finally {
      setManualCheck(false);
    }
  };

  const checking = manualCheck || updating;
  // Multi-window (Phase 3a): the updater relaunches the whole process after
  // installing, so it follows the reactive, exclusive window role.
  const canCheckForUpdates = hasRole && testProfile === null;

  let checkNote: ReactNode = null;
  let checkError: string | null = null;
  if (testProfile !== null || (!hasRole && !lastCheck)) {
    checkNote = testProfile ? appInfoSettingsStrings.disabledInTestMode : appInfoSettingsStrings.mainWindowOnly;
  } else if (manualCheck && hasRole) {
    checkNote = <span role="status">{updateStrings.checking}</span>;
  } else if (lastCheck) {
    const when = formatCheckedAt(lastCheck.updatedAt);
    if (lastCheck.phase === "error") {
      checkNote = when;
      checkError = lastCheck.message;
    } else {
      checkNote = <span role="status">{lastCheck.message || appInfoSettingsStrings.updateAvailable}・{when}</span>;
    }
  }
  const toggle = (section: "changes" | "fonts" | "software") => () => setOpened(opened === section ? null : section);

  return (
    <div style={{ minWidth: 0 }}>
      <SettingScreenName>{appInfoSettingsStrings.heading}</SettingScreenName>
      <SettingCard>
        <SettingRow name={appInfoSettingsStrings.versionName(currentVersion)} note={checkNote}>
          {canCheckForUpdates && (
            <button
              type="button"
              onClick={handleCheckUpdate}
              disabled={checking}
              style={{ ...smallButton, opacity: checking ? 0.5 : 1, cursor: checking ? "wait" : "pointer" }}
            >
              {appInfoSettingsStrings.checkUpdatesButton}
            </button>
          )}
        </SettingRow>
        {checkError !== null && (
          <div role="alert" style={{ padding: "0 16px 8px", fontSize: "var(--cmux-text-12)", color: "var(--cmux-red)" }}>
            {checkError}。{hasRole ? appInfoSettingsStrings.retryHint : appInfoSettingsStrings.mainWindowOnly}
          </div>
        )}
        {canCheckForUpdates && hasUpdate && (
          <div style={{ padding: "10px 16px", borderTop: "1px solid var(--cmux-border-hairline)" }}>
            <UpdateConfirmation />
          </div>
        )}
        {releaseNotes?.body && (
          <OpenRow id="cmux-about-changes" name={appInfoSettingsStrings.changesHeading} label={appInfoSettingsStrings.see}
            open={opened === "changes"} onToggle={toggle("changes")}>
            <ul tabIndex={0} style={{
              margin: 0, padding: "10px 16px 10px 34px", maxHeight: 240, overflowY: "auto",
              fontSize: "var(--cmux-text-13)", lineHeight: 1.7, overflowWrap: "anywhere",
              color: "var(--cmux-text-secondary)",
            }}>
              {releaseNotes.body.split(/\n(?=- )/).map((item, index) => (
                <li key={index} style={{ whiteSpace: "pre-wrap" }}>{item.replace(/^- /, "")}</li>
              ))}
            </ul>
          </OpenRow>
        )}
      </SettingCard>

      <SettingCard>
        <FeedbackDestinationSection />
        <OpenRow id="cmux-about-fonts" name={appInfoSettingsStrings.fontLicenseHeading} label={appInfoSettingsStrings.see}
          open={opened === "fonts"} onToggle={toggle("fonts")}>
          <pre style={licenseStyle}>{bundledFontLicense}</pre>
        </OpenRow>
        <OpenRow id="cmux-about-software" name={appInfoSettingsStrings.thirdPartyHeading} label={appInfoSettingsStrings.see}
          open={opened === "software"} onToggle={toggle("software")}>
          <pre style={licenseStyle}>{softwareNotices}</pre>
        </OpenRow>
        <SettingRow name={appInfoSettingsStrings.devTrialsSummary} note={appInfoSettingsStrings.devTrialsNote}>
          <SettingOpener open={devTrialsOpen} controls="cmux-about-dev"
            onToggle={() => { setDevTrialsOpen(!devTrialsOpen); setDevTrialsLoaded(true); }}>
            {appInfoSettingsStrings.openSection}
          </SettingOpener>
        </SettingRow>
        {/* Stays mounted once opened: folding it must not stop a running connection trial. */}
        {devTrialsLoaded && (
          <div id="cmux-about-dev" hidden={!devTrialsOpen}>
            <SettingDetail>
              <div style={{ padding: "10px 16px" }}>
                <div style={{ color: "var(--cmux-text-dim)", fontSize: "var(--cmux-text-11)", lineHeight: 1.6, marginBottom: 10 }}>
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
                <div style={{ color: "var(--cmux-text-dim)", fontSize: "var(--cmux-text-11)", lineHeight: 1.6, marginTop: 4 }}>
                  {notificationSettingsStrings.terminalProgressDiagnosticsHint}
                </div>
                <CodexAppServerSection />
                <DshAcpSection />
              </div>
            </SettingDetail>
          </div>
        )}
      </SettingCard>
    </div>
  );
}
