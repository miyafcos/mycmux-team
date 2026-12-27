// The "自動化" card of 作業の補助と自動化.
import { useEffect, useRef, useState } from "react";
import { open as chooseDirectory } from "@tauri-apps/plugin-dialog";
import {
  AGENT_DORMANCY_SETTINGS_EVENT, AGENT_DORMANT_MINUTES_STORAGE_KEY, dormancyPressureModeOf, readDormantMinutes, writeDormantMinutes,
  type DormancyPressureMode, type DormancyPressureSettings,
} from "../../../lib/agentDormancy";
import { getAppSettings, onAilogMirrorFullTextRootChanged, setAilogMirrorFullTextRoot } from "../../../lib/ipc";
import { recoverNamesFromContent, undoRecoveredNames, type NameRecoveryFeedback } from "../../../lib/nameRecoveryAction";
import { useAutoNameRuntimeStore } from "../../../stores/autoNameRuntimeStore";
import { useSettingsStore } from "../../../stores/settingsStore";
import { useToastStore } from "../../../stores/toastStore";
import {
  SettingCard, SettingDetail, SettingHeading, SettingOpener, SettingRow, SettingSegmented, SettingSwitch,
} from "../SettingControls";
import { aiSettingsStrings, featuresStrings as text, notificationSettingsStrings } from "../settingsStrings";
import { dialogButtonStyle } from "../tabStyles";

/** Minutes between checks, and how long without a work log counts as stalled. */
const CHECKS = [
  { interval: 5, stall: 20 },
  { interval: 10, stall: 45 },
  { interval: 30, stall: 90 },
];
const DORMANCY_PRESETS = [0, 30, 60, 120];
const PRESSURE_MODES: readonly DormancyPressureMode[] = ["off", "notify", "auto"];
const MIB_PER_GB = 1024;

type PressureKey = Exclude<keyof DormancyPressureSettings, "enabled">;
/** One row per level: free memory, number of tabs, idle minutes. */
const CONDITION_ROWS: readonly (readonly [PressureKey, PressureKey, PressureKey])[] = [
  ["memoryPressureMiB", "panePressureCount", "pressureIdleMinutes"],
  ["severeMemoryMiB", "severePaneCount", "severeIdleMinutes"],
];

const nameRecoveryFeedback: NameRecoveryFeedback = (result, undo) => {
  const messages = notificationSettingsStrings.autoNamingRecoveryMessages;
  useToastStore.getState().pushToast(
    messages[result],
    result === "failed" ? "error" : "info",
    undo ? { label: messages.undoAction, run: undo } : undefined,
  );
};

/** Keeps what is being typed; the saved value is normalized and would fight it. */
function ConditionNumber({ label, value, step, onCommit }: {
  label: string; value: number; step: number; onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <input type="number" className="cmux-set-num" aria-label={label} min={step} step={step}
      value={draft ?? String(value)}
      onChange={(event) => setDraft(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
      }}
      onBlur={(event) => {
        const next = event.currentTarget.valueAsNumber;
        if (draft !== null && next > 0 && next !== value) onCommit(next);
        setDraft(null);
      }} />
  );
}

function PressureConditions() {
  const pressure = useSettingsStore((state) => state.dormancyPressureSettings);
  const setPressure = useSettingsStore((state) => state.setDormancyPressureSettings);
  const allowUnread = useSettingsStore((state) => state.dormancyAllowUnreadCompletion);
  const setAllowUnread = useSettingsStore((state) => state.setDormancyAllowUnreadCompletion);
  const label = (column: number, level: number) => `${text.conditionHead[column]}（${text.conditionLevels[level]}）`;

  return (
    <SettingDetail id="cmux-memory-conditions">
      <table className="cmux-set-table">
        <thead>
          <tr>{text.conditionHead.map((head) => <th key={head} scope="col">{head}</th>)}</tr>
        </thead>
        <tbody>
          {CONDITION_ROWS.map(([memory, panes, idle], level) => (
            <tr key={memory}>
              <td data-heading={label(0, level)}>
                <ConditionNumber label={label(0, level)} step={0.5}
                  value={Number((pressure[memory] / MIB_PER_GB).toFixed(2))}
                  onCommit={(gb) => setPressure({ [memory]: gb * MIB_PER_GB })} />
                {` ${text.gbOrLess}`}
              </td>
              <td data-heading={label(1, level)}>
                {`${text.or} `}
                <ConditionNumber label={label(1, level)} step={1} value={pressure[panes]}
                  onCommit={(count) => setPressure({ [panes]: count })} />
                {` ${text.countOrMore}`}
              </td>
              <td data-heading={label(2, level)}>
                <ConditionNumber label={label(2, level)} step={1} value={pressure[idle]}
                  onCommit={(minutes) => setPressure({ [idle]: minutes })} />
                {` ${text.stopAfter}`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <SettingRow name={text.unread} note={text.unreadNote}>
        <SettingSwitch label={text.unread} checked={allowUnread} onChange={setAllowUnread} />
      </SettingRow>
    </SettingDetail>
  );
}

/** The folder that receives full copies of the conversation logs. */
function SaveFolderRow() {
  const [root, setRoot] = useState<string | null>();
  const [saving, setSaving] = useState(false);
  const [readError, setReadError] = useState(false);
  const [saveError, setSaveError] = useState<string>();
  const readRevision = useRef(0);
  const readAgain = useRef<() => void>(() => {});
  const latestSave = useRef(0);
  const confirmedSave = useRef(0);

  useEffect(() => {
    let mounted = true;
    let unlisten: (() => void) | undefined;
    const refresh = (savedRevision?: number) => {
      if (!mounted || (savedRevision !== undefined && savedRevision <= latestSave.current)) return;
      if (savedRevision !== undefined) latestSave.current = savedRevision;
      const observedSave = latestSave.current;
      const request = ++readRevision.current;
      const isCurrent = () => mounted && request === readRevision.current && observedSave >= confirmedSave.current;
      void getAppSettings().then((settings) => {
        if (!isCurrent()) return;
        confirmedSave.current = observedSave;
        setRoot(settings.ailog_mirror_full_text_root || null);
        setReadError(false);
      }, () => {
        if (isCurrent() && (observedSave === 0 || observedSave > confirmedSave.current)) {
          setReadError(true);
        }
      });
    };
    readAgain.current = refresh;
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
      }
    } catch (cause) {
      setSaveError(cause === "ailog.mirror.root_not_absolute"
        ? aiSettingsStrings.mirrorNotAbsoluteError
        : next === null ? aiSettingsStrings.mirrorStopError : aiSettingsStrings.mirrorSaveError);
    } finally {
      setSaving(false);
    }
  }

  async function pick() {
    setSaveError(undefined);
    try {
      const path = await chooseDirectory({ directory: true, multiple: false, defaultPath: root ?? undefined, title: text.save });
      if (typeof path === "string") await save(path);
    } catch {
      setSaveError(aiSettingsStrings.mirrorPickError);
    }
  }

  const disabled = root === undefined || saving;
  const readMessage = readError
    ? root === undefined ? aiSettingsStrings.mirrorReadInitialError : aiSettingsStrings.mirrorReadRefreshError
    : undefined;
  const status = root === undefined ? (readError ? null : aiSettingsStrings.mirrorLoading)
    : readError ? aiSettingsStrings.mirrorUnconfirmed : root;

  return (
    <div data-setting="save-folder">
      <SettingRow name={text.save} note={text.saveNote}>
        {status ? <span role="status" className="cmux-set-path">{status}</span> : null}
        <button type="button" style={dialogButtonStyle} disabled={disabled} onClick={() => void pick()}>
          {root ? text.changeFolder : text.pickFolder}
        </button>
        {root || (readError && root === null) ? (
          <button type="button" style={dialogButtonStyle} disabled={disabled} onClick={() => void save(null)}>
            {text.stopSaving}
          </button>
        ) : null}
      </SettingRow>
      {readMessage ? (
        <div role="alert" className="cmux-set-info">
          {readMessage} <button type="button" style={dialogButtonStyle} disabled={saving} onClick={() => readAgain.current()}>
            {aiSettingsStrings.mirrorRetry}
          </button>
        </div>
      ) : null}
      {saveError ? <div role="alert" className="cmux-set-info">{saveError}</div> : null}
    </div>
  );
}

export function AutomationTab() {
  const settings = useSettingsStore();
  const recovery = useAutoNameRuntimeStore((state) => state.recovery);
  const [dormantMinutes, setDormantMinutes] = useState(readDormantMinutes);
  const [conditionsOpen, setConditionsOpen] = useState(false);
  const [restSaveFailed, setRestSaveFailed] = useState(false);

  useEffect(() => {
    const refresh = () => {
      setDormantMinutes(readDormantMinutes());
      setRestSaveFailed(false);
    };
    const storage = (event: StorageEvent) => {
      if (event.key === null || event.key === AGENT_DORMANT_MINUTES_STORAGE_KEY) refresh();
    };
    window.addEventListener(AGENT_DORMANCY_SETTINGS_EVENT, refresh);
    window.addEventListener("storage", storage);
    return () => {
      window.removeEventListener(AGENT_DORMANCY_SETTINGS_EVENT, refresh);
      window.removeEventListener("storage", storage);
    };
  }, []);

  // On only when a notification really appears: the watch, its notice and
  // notifications as a whole.
  const notice = settings.dispatchWatchdogEnabled && settings.dispatchWatchdogNotify && settings.notificationsEnabled;
  const check = CHECKS.find(({ interval }) => interval === settings.dispatchWatchdogIntervalMinutes);
  const neverRest = dormantMinutes === 0;
  const naming = settings.autoPaneNamingEnabled || settings.autoWorkspaceNamingEnabled;
  const setNaming = (next: boolean) => {
    settings.setAutoPaneNamingEnabled(next);
    settings.setAutoWorkspaceNamingEnabled(next);
  };

  return (
    <SettingCard>
      <SettingHeading>{text.automation}</SettingHeading>

      <SettingRow name={text.notice} note={text.noticeNote}>
        <SettingSegmented label={text.every} value={check ? String(check.interval) : null}
          options={CHECKS.map(({ interval }) => ({
            value: String(interval), label: text.minutes(interval), disabled: !notice,
          }))}
          onChange={(value) => {
            const next = CHECKS.find(({ interval }) => String(interval) === value)!;
            settings.setDispatchWatchdogIntervalMinutes(next.interval);
            settings.setDispatchStallMinutes(next.stall);
          }} />
        <SettingSwitch id="cmux-delegation-watch-notify-heading" label={text.notice} checked={notice} onChange={settings.setDispatchWatchdogNotifyEnabled} />
      </SettingRow>

      <SettingRow name={text.rest} note={text.restNote}>
        <SettingSegmented label={text.rest} value={String(dormantMinutes)}
          options={DORMANCY_PRESETS.map((minutes) => ({
            value: String(minutes), label: minutes === 0 ? text.never : text.minutes(minutes),
          }))}
          onChange={(value) => setRestSaveFailed(writeDormantMinutes(Number(value)) === null)} />
      </SettingRow>
      {restSaveFailed ? <div role="alert" className="cmux-set-info">{text.restSaveError}</div> : null}

      <SettingRow name={text.low} note={text.lowNote} off={neverRest}>
        <SettingOpener open={conditionsOpen && !neverRest} controls="cmux-memory-conditions"
          onToggle={() => setConditionsOpen(!conditionsOpen)}>
          {text.condition}
        </SettingOpener>
        <SettingSegmented label={text.low}
          value={dormancyPressureModeOf(settings.dormancyPressureMode, settings.dormancyPressureSettings.enabled)}
          options={PRESSURE_MODES.map((mode) => ({ value: mode, label: text.lowOptions[mode], disabled: neverRest }))}
          onChange={settings.setDormancyPressureMode} />
      </SettingRow>
      {conditionsOpen && !neverRest ? <PressureConditions /> : null}

      <SettingRow name={text.sweep}>
        <SettingSegmented label={text.sweep} value={settings.autoSweepCloseWithoutConfirmation ? "now" : "review"}
          options={[{ value: "review", label: text.sweepReview }, { value: "now", label: text.sweepNow }]}
          onChange={(value) => settings.setAutoSweepCloseWithoutConfirmation(value === "now")} />
      </SettingRow>

      <SettingRow name={text.naming} note={text.namingNote}>
        {recovery ? (
          <button type="button" style={dialogButtonStyle} onClick={() => undoRecoveredNames(nameRecoveryFeedback)}>
            {notificationSettingsStrings.autoNamingUndoButton}
          </button>
        ) : null}
        <button type="button" style={{ ...dialogButtonStyle, whiteSpace: "nowrap" }} disabled={!naming}
          onClick={() => void recoverNamesFromContent(undefined, nameRecoveryFeedback)}>
          {text.nameAgain}
        </button>
        <SettingSwitch label={text.naming} checked={naming} onChange={setNaming} />
      </SettingRow>

      <SaveFolderRow />
    </SettingCard>
  );
}
