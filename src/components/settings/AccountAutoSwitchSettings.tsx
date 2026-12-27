import type { CliAccountProfile, CliLiveLogin, SwitchableCliProvider } from "../../lib/ipc";
import { eligibleTargets } from "../../lib/accountAutoSwitch";
import { PROVIDER_TITLE } from "../../lib/cliAccounts";
import { excludedTargetsFor, useAccountAutoSwitchStore } from "../../stores/accountAutoSwitchStore";
import { SettingCheck, SettingSwitch } from "./SettingControls";

const GROK_UNREAD_TARGET_NOTE =
  "残量を確かめられないアカウントは、切り替え先に選びません。";

export function AutoSwitchToggle({
  provider,
  profiles,
  live,
}: {
  provider: SwitchableCliProvider;
  /** This provider's registered accounts. */
  profiles: CliAccountProfile[];
  live: CliLiveLogin | undefined;
}) {
  const enabled = useAccountAutoSwitchStore((state) => state.enabled[provider] === true);
  const status = useAccountAutoSwitchStore((state) => state.status[provider]);
  const excludedTargets = useAccountAutoSwitchStore((state) => state.excludedTargets);
  const setEnabled = useAccountAutoSwitchStore((state) => state.setEnabled);
  const excluded = excludedTargetsFor({ excludedTargets }, provider);
  // One registered account has nowhere to go. A switch left on from before
  // stays operable so it can still be turned off.
  const unusable = profiles.length < 2;
  const targets = eligibleTargets(provider, profiles, live, excluded);
  const hint = !enabled
    ? unusable ? { text: "アカウントを 2 つ以上登録すると使えます", tone: "dim" } : null
    : unusable
      ? { text: "切り替え先にできる登録済みアカウントがありません。", tone: "warn" }
      : targets.length > 0
        ? null
        : profiles.some((profile) => profile.needs_relogin && !excluded.includes(profile.id)
            && profile.id !== live?.matched_profile_id)
          ? { text: "いまは切り替え先がありません。候補のアカウントで再ログインしてください。", tone: "warn" }
          : { text: "切り替え先の候補がありません。使用中以外のアカウントにチェックを入れてください。", tone: "warn" };

  const disabled = !enabled && unusable;

  return (
    <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", alignItems: "center",
      gap: 6, marginLeft: "auto", fontSize: "var(--cmux-text-12)" }}>
      <span>上限で自動切り替え</span>
      <SettingSwitch checked={enabled} disabled={disabled} label={`${PROVIDER_TITLE[provider]} のアカウントを自動で切り替える`}
        onChange={checked => setEnabled(provider, checked)} />
      {status && <span role="status">{status}</span>}
      {provider === "grok" && profiles.length > 1 && <span style={{ color: "var(--cmux-text-dim)" }}>{GROK_UNREAD_TARGET_NOTE}</span>}
      {hint && <span style={{ color: hint.tone === "warn" ? "var(--cmux-usage-warn)" : "var(--cmux-text-dim)" }}>{hint.text}</span>}
    </div>
  );
}

export function AutoSwitchCandidateCheckbox({
  profile,
  position,
}: {
  profile: CliAccountProfile;
  /** 1-based row number, given only when another row shows the same name and address. */
  position?: number;
}) {
  const included = useAccountAutoSwitchStore(
    (state) => !excludedTargetsFor(state, profile.provider).includes(profile.id),
  );
  const setTargetIncluded = useAccountAutoSwitchStore((state) => state.setTargetIncluded);
  // Names and addresses may repeat across accounts. The address keeps most of
  // them apart when read out; a pair that still repeats adds its row number.
  const detail = [profile.email, position ? `${position} 件目` : null].filter(Boolean).join("・");
  return (
    <SettingCheck
      label="切り替え先"
      checked={included}
      ariaLabel={`「${profile.label}」${detail ? `(${detail}) ` : ""}を自動切り替えの候補にする`}
      title={
        profile.needs_relogin
          ? "候補にしても、再ログインするまでは切り替え先になりません"
          : "自動切り替えの候補にします"
      }
      onChange={(checked) => setTargetIncluded(profile.provider, profile.id, checked)}
    />
  );
}
