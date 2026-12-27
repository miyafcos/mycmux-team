import { useEffect, useId, useState } from "react";
import { listLayoutBackups, type LayoutBackupSummary } from "../../../lib/ipc";
import { geminiLayoutWarning, restoreLayoutBackup } from "../../../lib/layoutRecovery";
import { SettingDetail, SettingOpener, SettingRow } from "../SettingControls";
import { dialogButtonStyle } from "../tabStyles";
import { launcherTabStrings as T } from "./launcherTabStrings";

export function PreviousLayouts() {
  // The first opening uses the count already fetched for the closed row.
  const [open, setOpen] = useState<boolean>();
  const id = useId();
  const [rows, setRows] = useState<LayoutBackupSummary[]>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  async function restore(row: LayoutBackupSummary) {
    setBusy(true);
    try {
      await restoreLayoutBackup(row);
      await load();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  async function load() {
    setRows(undefined);
    setFailed(false);
    try {
      setRows((await listLayoutBackups()).backups);
    } catch {
      setFailed(true);
    }
  }

  useEffect(() => { void load(); }, []);

  function toggle() {
    if (open === false && !busy && (rows || failed)) void load();
    setOpen(!open);
  }

  return <>
    <SettingRow name={T.previousLayoutsHeading} note={T.previousLayoutsNote}>
      <SettingOpener open={!!open} controls={id} onToggle={toggle}>
        {failed ? "一覧" : rows ? `${rows.length} つ` : "読み込み中…"}
      </SettingOpener>
    </SettingRow>
    {open && <SettingDetail id={id}>
      <LayoutList rows={rows} failed={failed} busy={busy} restore={restore} />
    </SettingDetail>}
  </>;
}

function LayoutList({ rows, failed, busy, restore }: {
  rows?: LayoutBackupSummary[];
  failed: boolean;
  busy: boolean;
  restore: (row: LayoutBackupSummary) => Promise<void>;
}) {
  if (failed) return <SettingRow name="控えを読み込めませんでした。一覧を開き直してください。" />;
  if (!rows) return <SettingRow name="読み込み中…" />;
  if (!rows.length) return <SettingRow name="戻せる配置はありません" />;
  return <>
    {rows.map(row => (
      <SettingRow key={row.id}
        name={`${new Date(row.timestampMs).toLocaleString("ja-JP")} · タブ ${row.tabCount} 個`}
        note={<>{row.workspaceNames.join("、")}{row.hasGemini && <><br />{geminiLayoutWarning}</>}</>}>
        <button type="button" style={dialogButtonStyle} disabled={busy}
          onClick={() => void restore(row)}>戻す</button>
      </SettingRow>
    ))}
  </>;
}
