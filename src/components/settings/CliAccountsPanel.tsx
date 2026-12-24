import { useEffect, useRef, useState, type CSSProperties } from "react";
import { confirm } from "../../lib/appConfirmation";
import { CliLoginProgress } from "../common/CliLoginProgress";
import { useCliAccountStore } from "../../stores/cliAccountStore";
import { useUsageStore } from "../../stores/usageStore";
import { AccountSubscriptionDetails } from "../common/AccountSubscriptionDetails";
import { openGeminiLogin, useCliLoginStore } from "../../stores/cliLoginStore";
import { useAccountListRefresh, type AccountManagementSection } from "../../lib/tabAccounts";
import { accountManagementSectionRendered } from "../../lib/mainDashboardRequests";
import { geminiNeedsLogin, rowMessage } from "../../lib/accountRows";
import { GEMINI_ADD_ACCOUNT, countAgyTabs, geminiAccountMessage, geminiSwitchWarningText, type GeminiProfile } from "../../lib/geminiAccounts";
import { useGeminiAccountStore } from "../../stores/geminiAccountStore";
import { useToastStore } from "../../stores/toastStore";
import { useAgentServiceVisibility } from "../../hooks/useAgentServiceVisibility";
import { usePaneMetadataStore } from "../../stores/paneMetadataStore";
import { useWorkspaceListStore } from "../../stores/workspaceListStore";
import { revealInExplorer, type CliAccountProfile, type CliOrphanSnapshot, type SwitchableCliProvider } from "../../lib/ipc";
import {
  SWITCHABLE_PROVIDERS,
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
import { AUTO_SWITCH_INTRO, AutoSwitchCandidateCheckbox, AutoSwitchToggle } from "./AccountAutoSwitchSettings";
import { TabAccountSettings, TabAccountSettingsProvider } from "./TabAccountSettings";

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

// The panel's own text runs at 12px, the label size of every other settings
// tab, and everything secondary (notes, meta lines, buttons) steps down to the
// xs token. Keep new text on these two sizes: the auto-switch labels used to
// inherit the browser's 16px and read larger than the rest of the dialog.
const noteStyle: CSSProperties = {
  margin: 0,
  color: "var(--cmux-text-dim)",
  fontSize: "var(--cmux-font-size-xs)",
};

// 候補 | account | actions, shared by a list's header and its rows.
const accountGridStyle: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "44px minmax(0, 1fr) auto",
  alignItems: "center",
  columnGap: "var(--cmux-space-4)",
  paddingRight: "var(--cmux-space-5)",
};

const listFrameStyle: CSSProperties = {
  border: "1px solid var(--cmux-border)",
  borderRadius: "var(--cmux-radius-md)",
  overflow: "hidden",
};

export function CliAccountsPanel({ accountSection, onLoginOpened }: {
  accountSection?: AccountManagementSection;
  onLoginOpened?: () => void;
} = {}) {
  const fetchError = useCliAccountStore((state) => state.fetchError);
  const operationError = useCliAccountStore((state) => state.operationError);
  const lastSwitchResult = useCliAccountStore((state) => state.lastSwitchResult);
  const orphans = useCliAccountStore((state) => state.orphans);
  const backupRoot = useCliAccountStore((state) => state.backupRoot);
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

  const openBackup = async (path?: string) => {
    const target = path ?? lastSwitchResult?.backup_dir ?? backupRoot;
    if (!target) return;
    try {
      await revealInExplorer(target);
    } catch {
      useToastStore.getState().pushToast(
        `バックアップフォルダーを開けませんでした。「${target}」を手動で開いてください。`,
        "warning",
      );
    }
  };

  return (
    <TabAccountSettingsProvider accountSection={accountSection}>
    <div ref={panelRef} style={{ display: "flex", flexDirection: "column", gap: "var(--cmux-space-7)", fontSize: 12 }}>
      <div style={{ display: "grid", gap: "var(--cmux-space-3)" }}>
        <p style={noteStyle}>
          claude / codex / grok コマンドのログイン状況を確認し、登録済みのアカウントに切り替えられます。認証ファイルは切り替え前に自動でバックアップします。切り替えはPC全体に適用され、新しく起動するセッションから反映されます。
        </p>
        <p style={noteStyle}>{AUTO_SWITCH_INTRO}</p>
      </div>

      <div style={{ display: "grid" }}>
        {SWITCHABLE_PROVIDERS.map((provider, index) => (
          <ProviderPanel key={provider} provider={provider} divided={index > 0} onLoginOpened={onLoginOpened} />
        ))}
      </div>
      <GeminiManagement onLoginOpened={onLoginOpened} />

      {orphans.length > 0 && <OrphanSnapshots orphans={orphans} />}

      {fetchError && (
        <div style={{ color: "var(--cmux-usage-danger)", fontSize: "var(--cmux-font-size-xs)" }}>{fetchError}</div>
      )}
      {operationError && (
        <div style={{ display: "grid", gap: "var(--cmux-space-2)" }}>
          <NoticeWithClose
            text={operationError}
            color="var(--cmux-usage-danger)"
            onClose={dismissOperationError}
          />
          {backupRoot && (
            <button type="button" onClick={() => void openBackup(backupRoot)} style={{ ...inlineButtonStyle, justifySelf: "start" }}>
              バックアップフォルダーを開く
            </button>
          )}
        </div>
      )}
      {lastSwitchResult && (
        <div style={{ display: "grid", gap: "var(--cmux-space-2)", color: "var(--cmux-text-dim)", fontSize: "var(--cmux-font-size-xs)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "var(--cmux-space-3)" }}>
            <span>直近の切り替え: {lastSwitchResult.profile.label}</span>
            <button type="button" onClick={() => void openBackup()} style={inlineButtonStyle}>
              バックアップフォルダーを開く
            </button>
          </div>
          {lastSwitchResult.warnings.length > 0 && (
            <NoticeWithClose
              text={lastSwitchResult.warnings.map(cliAccountMessage).join(" ")}
              color="var(--cmux-usage-warn)"
              onClose={dismissSwitchWarnings}
            />
          )}
          <div title={lastSwitchResult.backup_dir}>バックアップ: {lastSwitchResult.backup_dir}</div>
        </div>
      )}

      <p
        style={{
          ...noteStyle,
          borderTop: "1px solid var(--cmux-border-hairline)",
          paddingTop: "var(--cmux-space-5)",
        }}
      >
        補足: 「現在のログインを登録/更新」は、すでに <code>claude /login</code> / <code>codex login</code> / <code>grok login</code> でログイン済みのアカウントを取り込むためのボタンです。Codex の切り替えは auth.json 全体を入れ替えるため、OPENAI_API_KEY を手動設定している場合はそれも切り替わります (切り替え前の内容はバックアップに残ります)。
      </p>
    </div>
    </TabAccountSettingsProvider>
  );
}

/**
 * One provider: who is logged in, whether mycmux may switch on its own, and
 * the registered accounts with a 候補 tick for each. Adding an account opens
 * the CLI login in a pane whose config directory points at a staging copy, so
 * the account that is currently logged in is never disturbed.
 */
function ProviderPanel({ provider, divided, onLoginOpened }: {
  provider: SwitchableCliProvider;
  divided: boolean;
  onLoginOpened?: () => void;
}) {
  // Stable-reference selectors; derive per-provider views outside (see
  // CliAccountMenu.tsx for the rationale).
  const allLive = useCliAccountStore((state) => state.live);
  const allProfiles = useCliAccountStore((state) => state.profiles);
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
  const serviceVisible = useAgentServiceVisibility();
  const captureBusyKey = `capture:${provider}`;
  const intendedProfile = intendedActiveId
    ? allProfiles.find((profile) => profile.id === intendedActiveId)
    : null;
  const intendedMismatch = Boolean(
    !fetchError
      && intendedActiveId
      && live
      && !live.error
      && intendedActiveId !== live.matched_profile_id,
  );

  return (
    <section
      aria-label={PROVIDER_TITLE[provider]}
      data-account-provider={provider}
      tabIndex={-1}
      style={{
        display: "grid",
        gap: "var(--cmux-space-5)",
        ...(divided
          ? {
              marginTop: "var(--cmux-space-7)",
              paddingTop: "var(--cmux-space-7)",
              borderTop: "1px solid var(--cmux-border-hairline)",
            }
          : {}),
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "var(--cmux-space-4)" }}>
        <h4 style={{ margin: 0, fontSize: "inherit", fontWeight: 700 }}>{PROVIDER_TITLE[provider]}</h4>
        <span
          style={{
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            color: "var(--cmux-text-tertiary)",
            fontSize: "var(--cmux-font-size-xs)",
          }}
        >
          {live?.error
            ? cliAccountMessage(live.error)
            : live?.present
              ? `ログイン中: ${live.email ?? live.identity_key ?? "(不明)"}${live.matched_profile_id ? "" : " (未登録)"}`
              : "未ログイン"}
        </span>
      </div>
      {provider === "grok" && live?.present && !live.error && !live.matched_profile_id && (
        <p role="status" style={noteStyle}>
          {live.identity_key ? "現在のログインの登録を確認しています…" : "Grok でログインし直してください。"}
        </p>
      )}

      {provider === "codex" && serviceVisible("claude-codex") && (
        <p style={noteStyle}>claude-codex で GPT のモデルを使うときも、このアカウントの枠を使います。</p>
      )}

      <AutoSwitchToggle provider={provider} profiles={profiles} live={live} />

      {intendedMismatch && (
        <div style={{ color: "var(--cmux-usage-warn)", fontSize: "var(--cmux-font-size-xs)" }}>
          前回選択: {intendedProfile?.label ?? "削除済みのアカウント"}（現在のログインと不一致）
        </div>
      )}

      {profiles.length === 0 ? (
        <p style={noteStyle}>登録済みアカウントはありません</p>
      ) : (
        <div style={listFrameStyle}>
          <div
            style={{
              ...accountGridStyle,
              padding: "var(--cmux-space-3) var(--cmux-space-5) var(--cmux-space-3) 0",
              background: "var(--cmux-hover)",
              fontSize: "var(--cmux-font-size-xs)",
              fontWeight: 700,
            }}
          >
            <span style={{ textAlign: "center" }} title="自動切り替えの候補にするアカウント">候補</span>
            <span>アカウント</span>
            <span />
          </div>
          {profiles.map((profile, index) => {
            const activity = cliAccountProfileActivity(
              intendedActiveId,
              profile.id,
              live,
              fetchError,
            );
            return (
              <ProfileRow
                key={profile.id}
                profile={profile}
                onLoginOpened={onLoginOpened}
                active={activity.active}
                possiblyActive={activity.possiblyActive}
                candidatePosition={lookAlikes.has(lookAlikeKey(profile)) ? index + 1 : undefined}
              />
            );
          })}
        </div>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--cmux-space-3)" }}>
        <button
          type="button"
          onClick={async () => { if (await startLogin(provider, "new")) onLoginOpened?.(); }}
          disabled={providerBusy}
          aria-label={addAccountLabel(provider)}
          style={{ ...inlineButtonStyle, ...(providerBusy ? disabledButtonStyle : {}) }}
        >
          + アカウントを追加
        </button>
        <button
          type="button"
          onClick={() => void capture(provider)}
          disabled={providerBusy || !live?.present}
          style={{ ...inlineButtonStyle, ...(providerBusy || !live?.present ? disabledButtonStyle : {}) }}
        >
          {busyProfileId === captureBusyKey ? "登録中…" : "現在のログインを登録/更新"}
        </button>
      </div>
      {loginInFlight && <CliLoginProgress provider={provider} />}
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
  const needsLogin = row && geminiNeedsLogin(row);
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
  return <section aria-label="Gemini" data-account-provider="gemini" tabIndex={-1} style={{
    display: "grid", gap: "var(--cmux-space-5)", borderTop: "1px solid var(--cmux-border-hairline)",
    paddingTop: "var(--cmux-space-7)",
  }}>
    <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "var(--cmux-space-4)" }}>
      <h4 style={{ margin: 0, fontSize: "inherit", fontWeight: 700 }}>Gemini</h4>
      {supported && <span style={{ color: "var(--cmux-text-tertiary)", fontSize: "var(--cmux-font-size-xs)" }}>
        {live?.error ? geminiAccountMessage(live.error, cliAccountMessage)
          : live?.present ? `ログイン中: ${live.email ?? "(不明)"}` : "未ログイン"}
      </span>}
    </div>
    {needsLogin && <p style={noteStyle}>{rowMessage(row)}</p>}
    {live && !supported && <p style={noteStyle}>{geminiAccountMessage("cli_account.error.gemini_unsupported", cliAccountMessage)}</p>}
    {supported && (profiles.length === 0
      ? <p style={noteStyle}>登録済みアカウントはありません</p>
      : <div style={listFrameStyle}>
        {profiles.map(profile => <GeminiProfileRow key={profile.id} profile={profile}
          active={live?.matched_profile_id === profile.id} />)}
      </div>)}
    <div style={{ display: "flex", gap: "var(--cmux-space-3)", flexWrap: "wrap" }}>
      <button type="button" style={inlineButtonStyle} onClick={() => void openLogin()}>ログイン</button>
      <button type="button" style={inlineButtonStyle} onClick={() => setShowAdd(true)}>+ アカウントを追加</button>
    </div>
    {showAdd && <p role="status" style={noteStyle}>{GEMINI_ADD_ACCOUNT}</p>}
    {error != null && <NoticeWithClose text={geminiAccountMessage(error, cliAccountMessage)}
      color="var(--cmux-usage-danger)" onClose={dismissError} />}
    {busy && <p role="status" style={noteStyle}>処理中…</p>}
  </section>;
}

function GeminiProfileRow({ profile, active }: { profile: GeminiProfile; active: boolean }) {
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
  return <div data-gemini-profile={profile.id} style={{ display: "flex", alignItems: "center",
    gap: "var(--cmux-space-3)", padding: "var(--cmux-space-3) var(--cmux-space-5)" }}>
    {editing
      ? <LabelEditor value={labelDraft} onChange={setLabelDraft} onSave={() => void handleRename()}
        onCancel={cancelRename} disabled={busy !== null} />
      : <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
        title={profile.email}>{profile.label}{profile.label !== profile.email ? ` (${profile.email})` : ""}</span>}
    {active
      ? <span style={{ color: "var(--cmux-text-tertiary)", fontSize: "var(--cmux-font-size-xs)" }}>使用中</span>
      : <button type="button" disabled={busy !== null} onClick={() => void handleSwitch()}
        style={{ ...inlineButtonStyle, ...(busy !== null ? disabledButtonStyle : {}) }}>切り替え</button>}
    {!editing && <RowButton label="名前" onClick={() => { setLabelDraft(profile.label); setEditing(true); }} disabled={busy !== null} />}
    <button type="button" disabled={busy !== null || active} onClick={() => void handleDelete()}
      title={active ? "ログイン中のアカウントは、別のアカウントへ切り替えてから削除できます" : undefined}
      style={{ ...inlineButtonStyle, ...(busy !== null || active ? disabledButtonStyle : {}) }}>削除</button>
  </div>;
}

function ProfileRow({
  profile, onLoginOpened,
  active,
  possiblyActive,
  candidatePosition,
}: {
  profile: CliAccountProfile;
  onLoginOpened?: () => void;
  active: boolean;
  possiblyActive: boolean;
  candidatePosition?: number;
}) {
  const latestUsage = useUsageStore((state) => state.accounts.find((row) => row.profile_id === profile.id));
  const displayedPlan = latestUsage?.subscription?.plan ?? latestUsage?.plan ?? profile.plan;
  const busyProfileId = useCliAccountStore((state) => state.busyByProvider[profile.provider]);
  const switchTo = useCliAccountStore((state) => state.switchTo);
  const remove = useCliAccountStore((state) => state.remove);
  const rename = useCliAccountStore((state) => state.rename);
  const startLogin = useCliLoginStore((state) => state.start);
  const paneMetadata = usePaneMetadataStore((state) => state.metadata);
  const volatilePaneMetadata = usePaneMetadataStore((state) => state.volatileMetadata);
  const [editing, setEditing] = useState(false);
  const [labelDraft, setLabelDraft] = useState(profile.label);
  const providerBusy = busyProfileId !== null;

  const handleSwitch = async () => {
    if (!canSwitchCliAccount(active, providerBusy, profile.needs_relogin)) return;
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

  return (
    <div
      data-cli-account-row={profile.id}
      tabIndex={-1}
      style={{
        ...accountGridStyle,
        padding: "var(--cmux-space-4) var(--cmux-space-5) var(--cmux-space-4) 0",
        borderTop: "1px solid var(--cmux-border-hairline)",
      }}
    >
      <span style={{ display: "flex", justifyContent: "center" }}>
        <AutoSwitchCandidateCheckbox profile={profile} position={candidatePosition} />
      </span>

      <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: "var(--cmux-space-1)" }}>
        <span style={{ display: "flex", alignItems: "center", gap: "var(--cmux-space-3)", minWidth: 0 }}>
          {editing ? (
            <LabelEditor value={labelDraft} onChange={setLabelDraft} onSave={() => void handleRename()}
              onCancel={cancelRename} disabled={providerBusy} />
          ) : (
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{profile.label}</span>
          )}
          {/* Outside the edit switch: renaming the live account must not hide which one it is. */}
          {active && <StateTag color="var(--cmux-usage-ok)">使用中</StateTag>}
          {profile.needs_relogin && <StateTag color="var(--cmux-usage-warn)">要再ログイン</StateTag>}
        </span>
        <span style={{ color: "var(--cmux-text-tertiary)", fontSize: "var(--cmux-font-size-xs)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {[profile.email, displayedPlan, `登録: ${formatDate(profile.captured_at)}`, formatLastSwitched(profile.last_switched_at)]
            .filter(Boolean)
            .join(" · ")}
        </span>
        {latestUsage && <AccountSubscriptionDetails row={latestUsage} />}
      </div>

      <span style={{ display: "flex", gap: "var(--cmux-space-2)", flexShrink: 0 }}>
        {/*
          A profile that lost its refresh token is kept rather than deleted, so
          this button repairs it in place: same id, same label, new credentials.
        */}
        {profile.needs_relogin && (
          <RowButton
            label="再ログイン"
            onClick={async () => { if (await startLogin(profile.provider, "reauth", profile.id)) onLoginOpened?.(); }}
            disabled={providerBusy}
          />
        )}
        {!active && (
          <RowButton
            label={busyProfileId === profile.id ? "切替中…" : "切り替え"}
            onClick={() => void handleSwitch()}
            disabled={providerBusy || profile.needs_relogin}
          />
        )}
        {!editing && <RowButton label="名前" onClick={() => { setLabelDraft(profile.label); setEditing(true); }} disabled={providerBusy} />}
        <RowButton label="削除" onClick={() => void handleDelete()} disabled={providerBusy} danger />
      </span>
      <TabAccountSettings profile={profile} onLoginOpened={onLoginOpened} />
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
          if (event.key === "Enter" && !event.nativeEvent.isComposing) onSave();
          if (event.key === "Escape" && !event.nativeEvent.isComposing) {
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
    <section style={{ display: "grid", gap: "var(--cmux-space-4)" }} aria-label="未登録の保存情報">
      <h4 style={{ margin: 0, fontSize: "inherit", fontWeight: 700 }}>未登録の保存情報</h4>
      <p style={noteStyle}>
        アカウントを切り替える前に保存した、未登録のログイン情報です。後で使うものは「登録する」、不要なものは「破棄する」を選んでください。
      </p>
      <div style={listFrameStyle}>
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
    if (ok) useToastStore.getState().pushToast("未登録の保存情報をアカウント一覧へ登録しました。", "info");
  };

  const discard = async () => {
    if (busy) return;
    const accepted = await confirm(
      "この未登録の保存情報を破棄します。保存されている認証情報は削除され、元に戻せません。現在のログイン状態は変わりません。",
      {
        title: "未登録の保存情報を破棄する",
        kind: "warning",
        okLabel: "破棄する",
        cancelLabel: "キャンセル",
      },
    ).catch(() => false);
    if (!accepted) return;
    const ok = await resolveOrphan(orphan, "discard");
    if (ok) useToastStore.getState().pushToast("未登録の保存情報を破棄しました。", "info");
  };

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: "var(--cmux-space-4)",
        padding: "var(--cmux-space-4) var(--cmux-space-5)",
        borderTop: first ? "none" : "1px solid var(--cmux-border-hairline)",
      }}
    >
      <div style={{ minWidth: 0, flex: 1, display: "grid", gap: "var(--cmux-space-1)" }}>
        <div>{orphan.provider ? PROVIDER_TITLE[orphan.provider] : "読み取り不能"} · {orphan.email ?? orphan.identity_key ?? orphan.id}</div>
        <div style={{ color: "var(--cmux-text-tertiary)", fontSize: "var(--cmux-font-size-xs)" }}>
          保存: {formatDate(orphan.captured_at)}
          {orphan.error ? ` · ${cliAccountMessage(orphan.error)}` : ""}
        </div>
      </div>
      <span style={{ display: "flex", gap: "var(--cmux-space-2)" }}>
        <RowButton label={busy ? "処理中…" : "登録する"} onClick={() => void register()} disabled={busy || !orphan.provider || Boolean(orphan.error)} />
        <RowButton label="破棄する" onClick={() => void discard()} disabled={busy} danger />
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
