import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { confirm } from "../../lib/appConfirmation";
import { CliLoginProgress } from "../common/CliLoginProgress";
import { useCliAccountStore } from "../../stores/cliAccountStore";
import { useUsageStore } from "../../stores/usageStore";
import { AccountSubscriptionDetails } from "../common/AccountSubscriptionDetails";
import { openGeminiLogin, useCliLoginStore } from "../../stores/cliLoginStore";
import { useAccountListRefresh, type AccountManagementSection } from "../../lib/tabAccounts";
import { accountManagementSectionRendered } from "../../lib/mainDashboardRequests";
import { formatPct, formatUpdatedAt, rowMessage, usageBarColor, usageErrorMessage } from "../../lib/accountRows";
import { GEMINI_ADD_ACCOUNT, countAgyTabs, geminiAccountMessage, geminiSwitchWarningText, type GeminiProfile } from "../../lib/geminiAccounts";
import { useGeminiAccountStore } from "../../stores/geminiAccountStore";
import { useToastStore } from "../../stores/toastStore";
import { useAgentServiceVisibility } from "../../hooks/useAgentServiceVisibility";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { revealInExplorer, type CliAccountProfile, type CliOrphanSnapshot, type ProfileUsage, type SwitchableCliProvider, type WindowStat } from "../../lib/ipc";
import {
  PROVIDER_TITLE,
  addAccountLabel,
  canSwitchCliAccount,
  cliAccountProfileActivity,
  cliAccountMessage,
  executeCliAccountSwitch,
  liveForProvider,
  orderCliAccountProfiles,
  runningAgentCounts,
  pinnedAgentCounts,
  runningAgentPaneDetails,
  switchWarningText,
} from "../../lib/cliAccounts";
import { grokAccountStrings, grokProductName } from "../../lib/grokAccountStrings";
import { useAccountAutoSwitchStore } from "../../stores/accountAutoSwitchStore";
import { isSetupTokenActive, useClaudeSetupTokenStore } from "../../stores/claudeSetupTokenStore";
import { AgentKindIcon } from "../icons/AgentIcons";
import { SettingRow } from "./SettingControls";
import { AutoSwitchCandidateCheckbox, AutoSwitchToggle } from "./AccountAutoSwitchSettings";
import { TabAccountSettings, TabAccountSettingsProvider, useTabRegistrationRequested } from "./TabAccountSettings";

const dateFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function formatDate(value: string | null): string {
  if (!value) return "-";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : dateFormatter.format(parsed);
}

function formatLastSwitched(value: string | null): string {
  if (!value || !Number.isFinite(Date.parse(value))) return "切替履歴なし";
  return `最終切替: ${formatDate(value)}`;
}

/** What a screen reader hears for an account: its name and address. */
function lookAlikeKey(profile: CliAccountProfile): string {
  return `${profile.label}\u0000${profile.email ?? ""}`;
}

function repeatedKeys(keys: string[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const key of keys) (seen.has(key) ? repeated : seen).add(key);
  return repeated;
}

const noteStyle: CSSProperties = {
  margin: 0,
  color: "var(--cmux-text-dim)",
  fontSize: "var(--cmux-font-size-xs)",
};

function UsageOnlyRow({ row }: { row: ProfileUsage }) {
  return <AccountRow name={row.email ?? row.label} usage={row} active={row.is_active}>
    {row.plan}
  </AccountRow>;
}

function AccountRow({ name, usage, active, actions, children, reveal, candidate }: {
  name: string;
  usage?: ProfileUsage;
  active: boolean;
  actions?: ReactNode;
  children?: ReactNode;
  reveal?: boolean;
  candidate?: ReactNode;
}) {
  const [expanded, setExpanded] = useState(Boolean(reveal));
  const detailId = useId();
  useEffect(() => { if (reveal) setExpanded(true); }, [reveal]);
  const gemini = usage?.provider === "gemini";
  const named = (key: string) => usage?.model_windows.find(item => item.key === key)?.window;
  const five = gemini ? named("Gemini 5h") : usage?.provider === "grok" ? null : usage?.five_hour;
  const week = gemini ? named("Gemini 7d") : usage?.seven_day;
  const message = usage && rowMessage(usage);
  const full = (five?.pct ?? 0) >= 100 || (week?.pct ?? 0) >= 100;

  return <>
    <div className="cmux-account-line">
      <div style={{ minWidth: 0 }}>{name}</div>
      <UsageMeter period="5 時間" stat={five} />
      <UsageMeter period="1 週間" stat={week} />
      <div className="cmux-account-actions">
        {active && <StateTag color="var(--cmux-usage-ok)">使用中</StateTag>}
        {full && <StateTag color="var(--cmux-usage-danger)">上限</StateTag>}
        {message && !full && <span style={noteStyle}>
          {usage?.state === "cooldown" ? "更新待ち" : usage?.state === "needs_relogin" ? "ログイン切れ" : "取得できません"}
        </span>}
        {candidate}
        {actions}
        <button type="button" style={inlineButtonStyle} aria-expanded={expanded} aria-controls={detailId}
          title="詳しく見る" aria-label={`${name} の詳細`}
          onClick={() => setExpanded(!expanded)}>⋯</button>
      </div>
    </div>
    <div id={detailId} hidden={!expanded} className="cmux-account-detail">
      {expanded && usage && <UsageDetails row={usage} />}
      {children}
    </div>
  </>;
}

function UsageMeter({ period, stat }: { period: string; stat?: WindowStat | null }) {
  return <div className="cmux-account-meter">
    <span className="cmux-account-period">{period}</span>
    {stat ? <>
      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
        <span style={{ width: "4em", height: 5, borderRadius: 4, background: "var(--cmux-border)" }}>
          <span style={{ display: "block", width: `${Math.max(0, Math.min(100, stat.pct))}%`,
            height: "100%", borderRadius: 4, background: usageBarColor(stat.pct) }} />
        </span>
        {formatPct(stat.pct)}
      </div>
      {stat.resets_at && <span style={noteStyle}>{formatUpdatedAt(stat.resets_at)} に戻る</span>}
    </> : "—"}
  </div>;
}

function UsageDetails({ row }: { row: ProfileUsage }) {
  const message = rowMessage(row);
  const failure = row.state === "cooldown" ? usageErrorMessage(row.error_code) || message : message;
  const limits = [
    { key: "7d Sonnet", window: row.seven_day_sonnet },
    { key: "7d Opus", window: row.seven_day_opus },
    ...row.model_windows.filter(item => row.provider !== "gemini" || !["Gemini 5h", "Gemini 7d"].includes(item.key)),
  ];
  return <>
    <div style={{ display: "flex", flexWrap: "wrap", gap: "4px 16px" }}>
      {limits.map(({ key, window }) => window && (
        <span key={key}>
          {row.provider === "grok" ? `${grokAccountStrings.breakdownLabel} ${grokProductName(key)}` : key} {formatPct(window.pct)}
          {window.resets_at && ` ・リセット ${formatUpdatedAt(window.resets_at)}`}
        </span>
      ))}
      <span>取得時刻 {formatUpdatedAt(row.fetched_at)}</span>
    </div>
    {failure && <div>最後の失敗: {failure}</div>}
    {message && message !== failure && <div>{message}</div>}
  </>;
}

export function CliAccountsPanel({ accountSection, onLoginOpened }: {
  accountSection?: AccountManagementSection;
  onLoginOpened?: () => void;
} = {}) {
  const fetchError = useCliAccountStore((state) => state.fetchError);
  const operationError = useCliAccountStore((state) => state.operationError);
  const lastSwitchResult = useCliAccountStore((state) => state.lastSwitchResult);
  const usageError = useUsageStore(state => state.lastError);
  const serviceVisible = useAgentServiceVisibility();
  const fetchAccounts = useCliAccountStore((state) => state.fetch);
  const dismissOperationError = useCliAccountStore((state) => state.dismissOperationError);
  const dismissSwitchWarnings = useCliAccountStore((state) => state.dismissSwitchWarnings);

  const panelRef = useRef<HTMLDivElement>(null);
  const requestedProfileAvailable = useCliAccountStore(state => Boolean(accountSection?.profileId
    && state.profiles.some(profile => profile.provider === accountSection.provider && profile.id === accountSection.profileId)));
  useAccountListRefresh(fetchAccounts);
  useEffect(() => {
    if (!accountSection) return;
    const section = panelRef.current?.querySelector<HTMLElement>(`[data-account-provider="${accountSection.provider}"]`);
    const row = requestedProfileAvailable && section
      ? [...section.querySelectorAll<HTMLElement>("[data-cli-account-row]")]
        .find(element => element.dataset.cliAccountRow === accountSection.profileId)
      : undefined;
    const target = row ?? section;
    target?.scrollIntoView?.({ block: "start" });
    target?.focus({ preventScroll: true });
    if (section) accountManagementSectionRendered(accountSection.provider);
  }, [accountSection, requestedProfileAvailable]);

  return (
    <TabAccountSettingsProvider accountSection={accountSection}>
      <div ref={panelRef} className="cmux-account-list" role="group" aria-label="アカウント別の使用量">
        <div className="cmux-account-line cmux-account-columns">
          <span>アカウント</span><span>5 時間</span><span>1 週間</span>
        </div>
        {usageError && <div role="alert" className="cmux-account-detail">{usageError}</div>}
        <ProviderPanel provider="claude" onLoginOpened={onLoginOpened} />
        <ProviderPanel provider="codex" onLoginOpened={onLoginOpened} />
        {serviceVisible("claude-codex") && (
          <div className="cmux-account-provider">
            <AgentKindIcon kind="claude-codex" size={16} />
            <strong>claude-codex</strong><span style={noteStyle}>Codex と同じアカウント</span>
          </div>
        )}
        <GeminiManagement onLoginOpened={onLoginOpened} />
        <ProviderPanel provider="grok" onLoginOpened={onLoginOpened} />
        {fetchError && <div role="alert" className="cmux-account-detail">{fetchError}</div>}
        {operationError && <NoticeWithClose text={operationError} color="var(--cmux-usage-danger)" onClose={dismissOperationError} />}
        {lastSwitchResult && (
          <div className="cmux-account-detail">
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <span>直近の切り替え: {lastSwitchResult.profile.label}</span>
              <button type="button" onClick={() => void openBackup(lastSwitchResult.backup_dir)} style={inlineButtonStyle}>
                バックアップフォルダーを開く
              </button>
            </div>
            {lastSwitchResult.warnings.length > 0 && (
              <NoticeWithClose text={lastSwitchResult.warnings.map(cliAccountMessage).join(" ")}
                color="var(--cmux-usage-warn)" onClose={dismissSwitchWarnings} />
            )}
            <div>{lastSwitchResult.backup_dir}</div>
          </div>
        )}
      </div>
    </TabAccountSettingsProvider>
  );
}

export function AccountBackups() {
  const orphans = useCliAccountStore((state) => state.orphans);
  const backupRoot = useCliAccountStore((state) => state.backupRoot);
  return <>
    <SettingRow name="切り替える前のログインの控え">
      <button type="button" style={inlineButtonStyle} disabled={!backupRoot}
        onClick={() => { if (backupRoot) void openBackup(backupRoot); }}>フォルダを開く</button>
    </SettingRow>
    {orphans.length > 0 && <OrphanSnapshots orphans={orphans} />}
  </>;
}

async function openBackup(target: string) {
  try {
    await revealInExplorer(target);
  } catch {
    useToastStore.getState().pushToast(
      `バックアップフォルダーを開けませんでした。「${target}」を手動で開いてください。`,
      "warning",
    );
  }
}

function ProviderPanel({ provider, onLoginOpened }: {
  provider: SwitchableCliProvider;
  onLoginOpened?: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const accounts = useUsageStore(state => state.accounts);
  const allLive = useCliAccountStore((state) => state.live);
  const allProfiles = useCliAccountStore((state) => state.profiles);
  const hasLoaded = useCliAccountStore(state => state.hasLoaded);
  const live = liveForProvider(allLive, provider);
  const profiles = orderCliAccountProfiles(allProfiles.filter((profile) => profile.provider === provider));
  // Rows another row cannot be told apart from by ear; their 候補 ticks add a row number.
  const lookAlikes = repeatedKeys(profiles.map(lookAlikeKey));
  const intendedActiveId = useCliAccountStore((state) => state.active[provider]);
  const fetchError = useCliAccountStore((state) => state.fetchError);
  const busyProfileId = useCliAccountStore((state) => state.busyByProvider[provider]);
  const capture = useCliAccountStore((state) => state.capture);
  const loginInFlight = useCliLoginStore((state) => Boolean(state.byProvider[provider]));
  const startLogin = useCliLoginStore((state) => state.start);
  const providerBusy = busyProfileId !== null;
  const captureBusyKey = `capture:${provider}`;
  const intendedProfile = intendedActiveId
    ? profiles.find((profile) => profile.id === intendedActiveId)
    : null;
  const intendedMismatch = Boolean(
    !fetchError
      && intendedActiveId
      && live
      && !live.error
      && intendedActiveId !== live.matched_profile_id,
  );

  const readings = new Map(accounts.filter(row => row.provider === provider).map(row => [row.profile_id, row]));
  // A captured login can appear in the inventory before its next quota refresh.
  const liveOnly = accounts.find(row => row.provider === provider && !row.registered);
  if (liveOnly?.email && live?.matched_profile_id
    && profiles.some(profile => profile.id === live.matched_profile_id && profile.email === liveOnly.email)) {
    readings.delete(liveOnly.profile_id);
    if (!readings.has(live.matched_profile_id)) readings.set(live.matched_profile_id, liveOnly);
  }
  const rows = profiles.map((profile, index) => {
    const activity = cliAccountProfileActivity(intendedActiveId, profile.id, live, fetchError);
    const reading = readings.get(profile.id);
    readings.delete(profile.id);
    return <ProfileRow key={profile.id} profile={profile} usage={reading} onLoginOpened={onLoginOpened}
      active={activity.active} possiblyActive={activity.possiblyActive}
      candidatePosition={lookAlikes.has(lookAlikeKey(profile)) ? index + 1 : undefined} />;
  });

  // The inventory can reflect a removal before the next usage snapshot, also across windows.
  const usageOnly = [...readings.values()].filter(row => !row.registered || !hasLoaded || fetchError);

  return (
    <section aria-label={PROVIDER_TITLE[provider]} data-account-provider={provider} tabIndex={-1}>
      <div className="cmux-account-provider">
        <AgentKindIcon kind={provider} size={16} />
        <strong>{PROVIDER_TITLE[provider]}</strong>
        <button type="button" style={inlineButtonStyle} aria-expanded={adding} aria-label={addAccountLabel(provider)}
          title="アカウントを追加" onClick={() => setAdding(!adding)}>＋</button>
        <AutoSwitchToggle provider={provider} profiles={profiles} live={live} />
      </div>
      {adding && (
        <div className="cmux-account-detail">
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button type="button" style={inlineButtonStyle} disabled={providerBusy}
              onClick={async () => { if (await startLogin(provider, "new")) onLoginOpened?.(); }}>
              + アカウントを追加
            </button>
            <button type="button" style={inlineButtonStyle} disabled={providerBusy || !live?.present}
              onClick={() => void capture(provider)}>
              {busyProfileId === captureBusyKey ? "登録中…" : "現在のログインを登録/更新"}
            </button>
          </div>
          {live?.present && <p style={noteStyle}>ログイン中: {live.email ?? "(不明)"}</p>}
        </div>
      )}
      {loginInFlight && <CliLoginProgress provider={provider} />}
      {live?.error && <div role="alert" className="cmux-account-detail">{cliAccountMessage(live.error)}</div>}
      {provider === "grok" && live?.present && !live.error && !live.matched_profile_id && (
        <p role="status" className="cmux-account-detail">
          {live.identity_key ? "ログイン中のアカウントを確認しています…" : "Grok でログインし直してください。"}
        </p>
      )}
      {intendedMismatch && (
        <div className="cmux-account-detail" style={{ color: "var(--cmux-usage-warn)" }}>
          前回選択: {intendedProfile?.label ?? "削除済みのアカウント"}（現在のログインと不一致）
        </div>
      )}
      {rows}
      {usageOnly.map(row => <UsageOnlyRow key={row.profile_id} row={row} />)}
      {!rows.length && !usageOnly.length && <div className="cmux-account-detail">登録済みアカウントはありません</div>}
    </section>
  );
}

/**
 * Gemini: agy's one login, saved per account and switched by writing a saved
 * copy back. A second account is added by logging in again in agy; listing
 * registers it. Never part of automatic switching or per-tab accounts.
 */
function GeminiManagement({ onLoginOpened }: { onLoginOpened?: () => void }) {
  const row = useUsageStore(state => state.accounts.find(account => account.provider === "gemini"));
  const profiles = useGeminiAccountStore(state => state.profiles);
  const live = useGeminiAccountStore(state => state.live);
  const supported = useGeminiAccountStore(state => state.supported);
  const busy = useGeminiAccountStore(state => state.busy);
  const error = useGeminiAccountStore(state => state.error);
  const fetchAccounts = useGeminiAccountStore(state => state.fetch);
  const dismissError = useGeminiAccountStore(state => state.dismissError);
  const [showAdd, setShowAdd] = useState(false);
  useEffect(() => {
    void fetchAccounts();
    const onFocus = () => void fetchAccounts();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [fetchAccounts]);
  const openLogin = async () => {
    // Save the signed-in account first: logging in again replaces agy's login.
    if (!await fetchAccounts() && supported) {
      const ok = await confirm("いまの agy のログインを保存できませんでした。このままログインし直すと、いまのアカウントへは切り替えで戻れなくなることがあります。続けますか？", {
        title: "Gemini のログイン", kind: "warning", okLabel: "続ける", cancelLabel: "キャンセル",
      }).catch(() => false);
      if (!ok) return;
    }
    if (await openGeminiLogin()) onLoginOpened?.();
  };
  const saved = supported ? profiles : [];
  // Quotas belong to the login at fetch time. A switch can finish before its refresh.
  const owner = saved.find(profile => profile.email.toLowerCase() === row?.email?.toLowerCase());
  return <section aria-label="Gemini" data-account-provider="gemini" tabIndex={-1}>
    <div className="cmux-account-provider">
      <AgentKindIcon kind="gemini" size={16} />
      <strong>Gemini</strong>
      <button type="button" style={inlineButtonStyle} aria-label="Gemini のアカウントを追加"
        title="アカウントを追加" aria-expanded={showAdd} onClick={() => setShowAdd(!showAdd)}>＋</button>
      <button type="button" style={inlineButtonStyle} disabled={busy !== null} onClick={() => void openLogin()}>ログイン</button>
    </div>
    {showAdd && <p role="status" className="cmux-account-detail">{GEMINI_ADD_ACCOUNT}</p>}
    {supported && live?.error && <p className="cmux-account-detail">{geminiAccountMessage(live.error, cliAccountMessage)}</p>}
    {live && !supported && <p className="cmux-account-detail">{geminiAccountMessage(live.error ?? "cli_account.error.gemini_unsupported", cliAccountMessage)}</p>}
    {saved.map(profile => <GeminiProfileRow key={profile.id} profile={profile}
      usage={profile === owner ? row : undefined} active={live?.matched_profile_id === profile.id} />)}
    {row && !owner && <UsageOnlyRow row={row} />}
    {supported && !saved.length && !row && <div className="cmux-account-detail">登録済みアカウントはありません</div>}
    {error != null && <NoticeWithClose text={geminiAccountMessage(error, cliAccountMessage)}
      color="var(--cmux-usage-danger)" onClose={dismissError} />}
    {busy && <p role="status" className="cmux-account-detail">処理中…</p>}
  </section>;
}

function GeminiProfileRow({ profile, active, usage }: { profile: GeminiProfile; active: boolean; usage?: ProfileUsage }) {
  const busy = useGeminiAccountStore(state => state.busy);
  const switchTo = useGeminiAccountStore(state => state.switchTo);
  const remove = useGeminiAccountStore(state => state.remove);
  const rename = useGeminiAccountStore(state => state.rename);
  const [editing, setEditing] = useState(false);
  const [labelDraft, setLabelDraft] = useState(profile.label);
  const refreshUsage = useUsageStore(state => state.fetch);
  const handleSwitch = async () => {
    if (active || busy) return;
    const warning = geminiSwitchWarningText(countAgyTabs(useWorkspaceListStore.getState().workspaces,
      usePaneMetadataStore.getState().volatileMetadata), profile.label);
    const ok = await confirm(warning, { title: "Gemini のアカウントを切り替える", kind: "warning",
      okLabel: "切り替える", cancelLabel: "キャンセル" }).catch(() => false);
    if (ok && await switchTo(profile.id)) void refreshUsage(true);
  };
  const handleDelete = async () => {
    if (busy || active) return;
    const body = `「${profile.label}」の登録を一覧から外します。保存済みのログインはバックアップフォルダーの removed に移し、消しません。agy のいまのログインは変わりません。`;
    const ok = await confirm(body, { title: "Gemini のアカウントを削除", kind: "warning",
      okLabel: "削除", cancelLabel: "キャンセル" }).catch(() => false);
    if (ok) await remove(profile.id);
  };
  const cancelRename = () => {
    setEditing(false);
    setLabelDraft(profile.label);
  };
  const handleRename = async () => {
    const trimmed = labelDraft.trim();
    if (!trimmed || trimmed === profile.label) cancelRename();
    else if (await rename(profile.id, trimmed)) setEditing(false);
  };
  return <div data-gemini-profile={profile.id}>
    <AccountRow name={profile.label === profile.email ? profile.label : `${profile.label} (${profile.email})`}
      active={active} usage={usage}
      actions={!active && <RowButton label="切り替える" disabled={busy !== null} onClick={() => void handleSwitch()} />}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {editing
          ? <LabelEditor value={labelDraft} onChange={setLabelDraft} onSave={() => void handleRename()}
            onCancel={cancelRename} disabled={busy !== null} />
          : <RowButton label="名前" onClick={() => { setLabelDraft(profile.label); setEditing(true); }} disabled={busy !== null} />}
        <button type="button" disabled={busy !== null || active} onClick={() => void handleDelete()}
          title={active ? "ログイン中のアカウントは、別のアカウントへ切り替えてから削除できます" : undefined}
          style={{ ...inlineButtonStyle, ...(busy !== null || active ? disabledButtonStyle : {}) }}>削除</button>
      </div>
    </AccountRow>
  </div>;
}

function ProfileRow({
  profile, onLoginOpened, usage: latestUsage,
  active,
  possiblyActive,
  candidatePosition,
}: {
  profile: CliAccountProfile;
  usage?: ProfileUsage;
  onLoginOpened?: () => void;
  active: boolean;
  possiblyActive: boolean;
  candidatePosition?: number;
}) {
  const displayedPlan = latestUsage?.subscription?.plan ?? latestUsage?.plan ?? profile.plan;
  const busyProfileId = useCliAccountStore((state) => state.busyByProvider[profile.provider]);
  const switchTo = useCliAccountStore((state) => state.switchTo);
  const remove = useCliAccountStore((state) => state.remove);
  const rename = useCliAccountStore((state) => state.rename);
  const startLogin = useCliLoginStore((state) => state.start);
  const [editing, setEditing] = useState(false);
  const [labelDraft, setLabelDraft] = useState(profile.label);
  const providerBusy = busyProfileId !== null;

  const handleSwitch = async () => {
    if (!canSwitchCliAccount(active, providerBusy, profile.needs_relogin)) return;
    const { metadata: paneMetadata, volatileMetadata: volatilePaneMetadata } = usePaneMetadataStore.getState();
    const workspaces = useWorkspaceListStore.getState().workspaces;
    const count = runningAgentCounts(paneMetadata, workspaces)[profile.provider];
    const paneDetails = runningAgentPaneDetails(paneMetadata, profile.provider, volatilePaneMetadata, workspaces);
    const warning = switchWarningText(count, profile.provider, profile.label, paneDetails, pinnedAgentCounts(paneMetadata, workspaces)[profile.provider]);
    await executeCliAccountSwitch(
      active,
      providerBusy,
      profile.needs_relogin,
      () =>
        confirm(warning, {
          title: "CLI アカウントを切り替える",
          kind: "warning",
          okLabel: "切り替える",
          cancelLabel: "キャンセル",
        }).catch(() => false),
      () => switchTo(profile.provider, profile.id),
    );
  };

  const handleDelete = async () => {
    if (providerBusy) return;
    const tabRemovalNotice = profile.provider === "claude"
      ? "このPCに保存したタブ用トークンも削除します。トークン自体は有効期限まで使えます。"
      : "タブ用のログイン登録も解除します。会話と設定ファイルは残ります。";
    const body = active
      ? `「${profile.label}」の登録と、切り替え用に保存したログイン情報を削除します。${tabRemovalNotice}今のログインは続きますが、別のアカウントに切り替えると、このログイン状態には戻せません。削除は取り消せません。`
      : possiblyActive
        ? `「${profile.label}」は前回選んだアカウントです。現在もログイン中かは確認できません。登録と切り替え用のログイン情報を削除すると、このログイン状態には戻せません。${tabRemovalNotice}削除は取り消せません。`
        : `「${profile.label}」の登録と、切り替え用に保存したログイン情報を削除します。${tabRemovalNotice}このアカウントには切り替えられなくなり、削除は取り消せません。`;
    const accepted = await confirm(body, {
      title: "CLI アカウントを削除する",
      kind: "warning",
      okLabel: "削除する",
      cancelLabel: "キャンセル",
    }).catch(() => false);
    if (!accepted) return;
    await remove(profile.provider, profile.id);
  };

  const handleRename = async () => {
    const trimmed = labelDraft.trim();
    if (!trimmed || trimmed === profile.label) {
      setEditing(false);
      setLabelDraft(profile.label);
      return;
    }
    const ok = await rename(profile.provider, profile.id, trimmed);
    if (ok) {
      setLabelDraft(trimmed);
      setEditing(false);
    }
  };

  const cancelRename = () => {
    setEditing(false);
    setLabelDraft(profile.label);
  };

  const recentlyAdded = useTabRegistrationRequested(profile);
  const resuming = useClaudeSetupTokenStore(state => profile.provider === "claude"
    && state.event?.profile_id === profile.id && isSetupTokenActive(state.event));
  const auto = useAccountAutoSwitchStore(state => state.enabled[profile.provider]);
  const needsLogin = profile.needs_relogin || latestUsage?.state === "needs_relogin";
  const relogin = <RowButton label="ログインし直す" disabled={providerBusy}
    onClick={async () => { if (await startLogin(profile.provider, "reauth", profile.id)) onLoginOpened?.(); }} />;

  return (
    <div data-cli-account-row={profile.id} tabIndex={-1}>
      <AccountRow name={profile.label} active={active} usage={latestUsage} reveal={recentlyAdded || resuming}
        candidate={auto && !profile.needs_relogin && (
          <AutoSwitchCandidateCheckbox profile={profile} position={candidatePosition} />
        )}
        actions={needsLogin ? relogin : !active && (
          <RowButton label={busyProfileId === profile.id ? "切替中…" : "切り替える"}
            onClick={() => void handleSwitch()} disabled={providerBusy} />
        )}>
        <div>{[profile.email !== profile.label && profile.email, displayedPlan, `登録: ${formatDate(profile.captured_at)}`,
          formatLastSwitched(profile.last_switched_at)].filter(Boolean).join(" · ")}</div>
        {latestUsage && <AccountSubscriptionDetails row={latestUsage} />}
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
          {editing ? (
            <LabelEditor value={labelDraft} onChange={setLabelDraft} onSave={() => void handleRename()}
              onCancel={cancelRename} disabled={providerBusy} />
          ) : (
            <RowButton label="名前" onClick={() => { setLabelDraft(profile.label); setEditing(true); }} disabled={providerBusy} />
          )}
          {!needsLogin && relogin}
          {needsLogin && !profile.needs_relogin && !active &&
            <RowButton label="切り替える" onClick={() => void handleSwitch()} disabled={providerBusy} />}
          <RowButton label="削除" onClick={() => void handleDelete()} disabled={providerBusy} danger />
        </div>
        <TabAccountSettings profile={profile} onLoginOpened={onLoginOpened} />
      </AccountRow>
    </div>
  );
}

/** A name field that cancels when focus leaves it, unless a save is running. */
function LabelEditor({ value, onChange, onSave, onCancel, disabled }: {
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  disabled: boolean;
}) {
  return (
    <span
      style={{ display: "flex", flex: 1, minWidth: 0, gap: "var(--cmux-space-2)" }}
      onBlur={(event) => {
        if (!disabled && !event.currentTarget.contains(event.relatedTarget as Node | null)) onCancel();
      }}
    >
      <input
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          // On a Mac the key that ends a conversion comes after its end, marked only by the key code.
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Enter") onSave();
          if (event.key === "Escape") {
            onCancel();
          }
        }}
        autoFocus
        style={{
          flex: 1,
          minWidth: 0,
          fontSize: "inherit",
          fontFamily: "inherit",
          background: "var(--cmux-bg)",
          color: "var(--cmux-text)",
          border: "1px solid var(--cmux-border)",
          borderRadius: 3,
          padding: "1px 4px",
        }}
      />
      <RowButton label="保存" onClick={onSave} disabled={disabled} />
      <RowButton label="取消" onClick={onCancel} disabled={disabled} />
    </span>
  );
}

function StateTag({ color, children }: { color: string; children: string }) {
  return (
    <span
      style={{
        flexShrink: 0,
        padding: "0 var(--cmux-space-3)",
        border: `1px solid color-mix(in srgb, ${color} 45%, transparent)`,
        borderRadius: "var(--cmux-radius-pill)",
        color,
        fontSize: "var(--cmux-font-size-xs)",
        lineHeight: 1.5,
        whiteSpace: "nowrap",
      }}
    >
      {children}
    </span>
  );
}

function OrphanSnapshots({ orphans }: { orphans: CliOrphanSnapshot[] }) {
  return (
    <section aria-label="一覧に無いログイン">
      <div className="cmux-set-heading">一覧に無いログイン</div>
      <div>
        {orphans.map((orphan, index) => <OrphanRow key={orphan.id} orphan={orphan} first={index === 0} />)}
      </div>
    </section>
  );
}

function OrphanRow({ orphan, first }: { orphan: CliOrphanSnapshot; first: boolean }) {
  const busyByProvider = useCliAccountStore((state) => state.busyByProvider);
  const resolveOrphan = useCliAccountStore((state) => state.resolveOrphan);
  const busy = orphan.provider ? busyByProvider[orphan.provider] !== null : false;

  const register = async () => {
    if (!orphan.provider || busy) return;
    const ok = await resolveOrphan(orphan, "register");
    if (ok) useToastStore.getState().pushToast("ログインを一覧に足しました。", "info");
  };

  const discard = async () => {
    if (busy) return;
    const accepted = await confirm(
      "このログインの保存情報を捨てます。保存されている認証情報は削除され、元に戻せません。現在のログイン状態は変わりません。",
      {
        title: "一覧に無いログインを捨てる",
        kind: "warning",
        okLabel: "捨てる",
        cancelLabel: "キャンセル",
      },
    ).catch(() => false);
    if (!accepted) return;
    const ok = await resolveOrphan(orphan, "discard");
    if (ok) useToastStore.getState().pushToast("ログインの保存情報を捨てました。", "info");
  };

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "var(--cmux-space-4)",
        padding: "var(--cmux-space-4) var(--cmux-space-5)",
        flexWrap: "wrap",
        borderTop: first ? "none" : "1px solid var(--cmux-border-hairline)",
      }}
    >
      <div style={{ minWidth: 0, flex: "1 1 12em", display: "grid", gap: "var(--cmux-space-1)" }}>
        <div>{orphan.provider ? PROVIDER_TITLE[orphan.provider] : "読み取り不能"} · {orphan.email ?? orphan.identity_key ?? orphan.id}</div>
        <div style={{ color: "var(--cmux-text-tertiary)", fontSize: "var(--cmux-font-size-xs)" }}>
          保存: {formatDate(orphan.captured_at)}
          {orphan.error ? ` · ${cliAccountMessage(orphan.error)}` : ""}
        </div>
      </div>
      <span style={{ display: "flex", flexWrap: "wrap", gap: "var(--cmux-space-2)" }}>
        <RowButton label={busy ? "処理中…" : "一覧に足す"} onClick={() => void register()} disabled={busy || !orphan.provider || Boolean(orphan.error)} />
        <RowButton label="捨てる" onClick={() => void discard()} disabled={busy} danger />
      </span>
    </div>
  );
}

function NoticeWithClose({ text, color, onClose }: { text: string; color: string; onClose: () => void }) {
  return (
    <div style={{ display: "flex", alignItems: "start", gap: "var(--cmux-space-3)", color, fontSize: "var(--cmux-font-size-xs)" }}>
      <span style={{ flex: 1 }}>{text}</span>
      <button type="button" onClick={onClose} aria-label="この通知を閉じる" title="閉じる" style={{ ...inlineButtonStyle, padding: 0, border: 0 }}>
        ×
      </button>
    </div>
  );
}

const inlineButtonStyle = {
  padding: "3px 8px",
  borderRadius: 4,
  border: "1px solid var(--cmux-border)",
  background: "none",
  color: "var(--cmux-text-secondary)",
  cursor: "pointer",
  fontSize: "var(--cmux-font-size-xs)",
  fontFamily: "inherit",
} as const;

const disabledButtonStyle = {
  color: "var(--cmux-text-dim)",
  cursor: "default",
  opacity: 0.6,
} as const;

function RowButton({
  label,
  onClick,
  disabled,
  danger = false,
}: {
  label: string;
  onClick: () => void;
  disabled: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      style={{
        padding: "2px 7px",
        borderRadius: 3,
        border: "1px solid var(--cmux-border)",
        background: "none",
        color: danger ? "var(--cmux-usage-danger)" : "var(--cmux-text-secondary)",
        cursor: disabled ? "default" : "pointer",
        fontSize: "var(--cmux-font-size-xs)",
        fontFamily: "inherit",
        opacity: disabled ? 0.6 : 1,
      }}
    >
      {label}
    </button>
  );
}
