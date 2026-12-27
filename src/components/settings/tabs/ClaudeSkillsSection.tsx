import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-shell";
import {
  claudeSkillsInstall, claudeSkillsStatus,
  type ClaudeSkillsInstallResult, type ClaudeSkillsStatus, type SkillState,
} from "../../../lib/claudeSkillsApi";
import {
  SettingCard, SettingDetail, SettingHeading, SettingOpener, SettingRow, SettingScreenName,
} from "../SettingControls";
import { settingsStrings } from "../settingsStrings";
import { dialogButtonStyle } from "../tabStyles";

// Keep copy together, following launcherTabStrings without adding an out-of-scope file.
const strings = {
  title: "Claude Code のスキル",
  states: { "not-installed": "入っていない", latest: "最新", outdated: "更新がある", "locally-modified": "自分で変えてある" },
  descriptions: {
    "session-dispatch": "別のタブの AI に仕事を頼む",
    "mycmux-bridge": "ほかのタブを見て、文を送る",
    oracmux: "Web の AI に相談する",
    "mycmux-collab": "Codex・Gemini・Grok と組んで進める",
  } as Record<string, string>,
  cli: "共通のツール", cliNote: "4 つのスキルが使う",
  claude: "Claude Code", claudeNote: "スキルを使うのに要る", claudeCommand: "npm install -g @anthropic-ai/claude-code",
  python: "Python", pythonNote: "スキルを動かすのに必要 (3.10 以上)",
  missing: "見つからない", howTo: "入れ方を開く", reopen: "もう一度開く",
  install: "入れる", update: "更新する", replace: "新しい物に替える",
  replaceNote: "今の物は、名前を変えて残す", replaceGo: "替える", cancel: "やめる",
  updateAll: "まとめて更新する", guide: "使い方", guideOpen: "開く",
  busy: "入れています…", loading: "確認中…", retry: "再確認",
};
const readme = "https://github.com/miyafcos/mycmux-team/blob/master/skills/claude/README.md";
const claudeSetup = "https://docs.claude.com/en/docs/claude-code/setup";
const pythonSetup = "https://www.python.org/downloads/";
const buttonStyle: CSSProperties = {
  ...dialogButtonStyle, padding: "3px 9px", fontSize: "var(--cmux-text-13)", whiteSpace: "nowrap",
};
const stateStyle: CSSProperties = { fontSize: "var(--cmux-text-12)", color: "var(--cmux-text-secondary)" };
const warnStyle: CSSProperties = { ...stateStyle, color: "var(--cmux-red)" };
const lineStyle: CSSProperties = { ...stateStyle, padding: "6px 16px", overflowWrap: "anywhere" };
const toolsStyle: CSSProperties = { ...lineStyle, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 };

export function ClaudeSkillsSection() {
  const [status, setStatus] = useState<ClaudeSkillsStatus | null>(null);
  // Reading the status is not one row's operation: it is said at the top and only a good read clears it.
  const [statusError, setStatusError] = useState("");
  // What failed, under the row it was asked from; `url` when it was a page that did not open.
  const [failure, setFailure] = useState<{ row: string; message: string; url?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [result, setResult] = useState<ClaudeSkillsInstallResult | null>(null);
  // The row whose button was pressed last: what happened is said under it.
  const [target, setTarget] = useState<string | null>(null);
  const running = useRef(false);
  const mounted = useRef(false);
  const reads = useRef(0);
  const refresh = async () => {
    // Only the newest read counts: another window can ask for one while one is in flight.
    const read = ++reads.current;
    try {
      const next = await claudeSkillsStatus();
      if (mounted.current && read === reads.current) { setStatus(next); setStatusError(""); }
    } catch (cause) { if (mounted.current && read === reads.current) setStatusError(String(cause)); }
  };
  useEffect(() => {
    mounted.current = true;
    void refresh();
    // Another settings window installed or updated something.
    const changed = listen("claude-skills://changed", () => { void refresh(); }).catch(() => undefined);
    return () => { mounted.current = false; void changed.then((stop) => stop?.()); };
  }, []);
  const run = async (row: string, names: string[], includeCli: boolean, force = false) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setTarget(row);
    setConfirm(null);
    setFailure(null);
    setResult(null);
    try {
      const next = await claudeSkillsInstall(names, force, includeCli);
      if (mounted.current) setResult(next);
      await refresh();
    } catch (cause) { if (mounted.current) setFailure({ row, message: String(cause) }); }
    finally { running.current = false; if (mounted.current) setBusy(false); }
  };
  const openPage = (row: string, url: string) => {
    setTarget(row);
    setResult(null);
    setFailure(null);
    void open(url).catch((cause) => { if (mounted.current) setFailure({ row, message: String(cause), url }); });
  };
  const button = (label: string, onClick: () => void, title?: string) => (
    <button type="button" style={buttonStyle} disabled={busy} title={title} onClick={onClick}>{label}</button>
  );
  const failed = (message: string, action: ReactNode) =>
    <div role="alert" style={{ ...toolsStyle, color: "var(--cmux-red)" }}>{message} {action}</div>;
  const report = (row: string) => <>
    {target === row && busy && <div role="status" style={lineStyle}>{strings.busy}</div>}
    {target === row && result && <div role="status" style={lineStyle}>
      <div>入れた・更新した {result.installed.length} 件 / 変更なし {result.skipped.length} 件 / エラー {result.errors.length} 件</div>
      {result.backups.length > 0 && <div>退避: {result.backups.map((path) => path.split(/[\\/]/).pop()).join("、")}</div>}
      {result.errors.length > 0 && <div role="alert" style={warnStyle}>{result.errors.join(" / ")}</div>}
    </div>}
    {failure?.row === row && failed(failure.message, failure.url
      ? button(strings.reopen, () => openPage(row, failure.url!))
      : button(strings.retry, () => { setFailure(null); void refresh(); }))}
  </>;
  const stateText = (state: SkillState) => <span style={stateStyle}>{strings.states[state]}</span>;
  const missingRow = (name: string, note: string, detail: string, url: string, command?: string) => <>
    <SettingRow name={name} note={note}>
      <span style={warnStyle} title={detail}>{strings.missing}</span>
      {button(strings.howTo, () => openPage(name, url), command)}
    </SettingRow>
    {report(name)}
  </>;
  const outdated = status?.skills.filter((skill) => skill.state === "outdated").map((skill) => skill.name) ?? [];
  const updates = outdated.length + (status?.cli.state === "outdated" ? 1 : 0);
  return (
    <section aria-label={strings.title} aria-busy={busy} style={{ minWidth: 0 }}>
      <SettingScreenName>{settingsStrings.tabs.integrations}</SettingScreenName>
      <SettingCard>
        <SettingHeading>{strings.title}</SettingHeading>
        {!status && !statusError && <div style={lineStyle}>{strings.loading}</div>}
        {statusError && failed(statusError, button(strings.retry, () => void refresh()))}
        {status && <>
          {status.skills.map((skill) => {
            const replacing = skill.state === "locally-modified" && confirm === skill.name;
            return <Fragment key={skill.name}>
              <SettingRow name={skill.name} note={strings.descriptions[skill.name]}>
                {stateText(skill.state)}
                {skill.state === "not-installed" && button(strings.install, () => void run(skill.name, [skill.name], false))}
                {skill.state === "outdated" && button(strings.update, () => void run(skill.name, [skill.name], false))}
                {skill.state === "locally-modified" && <SettingOpener open={replacing} controls={`cmux-skill-${skill.name}`}
                  onToggle={() => setConfirm(replacing ? null : skill.name)}>{strings.replace}</SettingOpener>}
              </SettingRow>
              {replacing && <SettingDetail id={`cmux-skill-${skill.name}`}>
                <div style={toolsStyle}>
                  <span>{strings.replaceNote}</span>
                  {button(strings.replaceGo, () => void run(skill.name, [skill.name], false, true))}
                  {button(strings.cancel, () => setConfirm(null))}
                </div>
              </SettingDetail>}
              {report(skill.name)}
            </Fragment>;
          })}
          <SettingRow name={strings.cli} note={strings.cliNote}>
            {stateText(status.cli.state)}
            {status.cli.state === "not-installed" && button(strings.install, () => void run(strings.cli, [], true))}
            {status.cli.state === "outdated" && button(strings.update, () => void run(strings.cli, [], true))}
          </SettingRow>
          {status.cli.startup_update && status.cli.startup_update.state !== "latest" &&
            <div role="status" style={lineStyle}>{status.cli.startup_update.message}</div>}
          {report(strings.cli)}
          {!status.prereq.claude.found && missingRow(strings.claude, strings.claudeNote, status.prereq.claude.detail, claudeSetup, strings.claudeCommand)}
          {!status.prereq.python.found && missingRow(strings.python, strings.pythonNote, status.prereq.python.detail, pythonSetup)}
          {updates >= 2 && <SettingRow name={strings.updateAll}>
            {button(strings.update, () => void run(strings.updateAll, outdated, status.cli.state === "outdated"))}
          </SettingRow>}
          {report(strings.updateAll)}
        </>}
        <SettingRow name={strings.guide}>
          {button(strings.guideOpen, () => openPage(strings.guide, readme), readme)}
        </SettingRow>
        {report(strings.guide)}
      </SettingCard>
    </section>
  );
}
