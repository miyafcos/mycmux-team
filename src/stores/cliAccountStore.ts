import { create } from "zustand";
import {
  captureCliAccount,
  listCliAccounts,
  removeCliAccount,
  renameCliAccount,
  resolveCliAccountOrphan,
  switchCliAccount,
  type CliAccountActivePointers,
  type CliAccountProfile,
  type CliAccountsSnapshot,
  type CliLiveLogin,
  type CliOrphanAction,
  type CliOrphanSnapshot,
  type SwitchableCliProvider,
  type CliSwitchResult,
} from "../lib/ipc";
import { cliAccountMessage } from "../lib/cliAccounts";
import { TRIAL_SWITCH_HOLDS } from "../lib/agentWireLifecycle";
import {
  SWITCH_REVERT_CHECK_MS,
  switchRevertMessage,
  switchWasReverted,
} from "../lib/switchRevertWatch";
import { useToastStore } from "./toastStore";
import { useUsageStore } from "./usageStore";

type BusyByProvider = Record<SwitchableCliProvider, string | null>;

export type SwitchExecution =
  | { kind: "switched"; result: CliSwitchResult }
  | { kind: "already_active" | "rejected" | "failed"; error: unknown }
  | { kind: "cancelled" };

const API_REJECTIONS = new Set([
  ...TRIAL_SWITCH_HOLDS,
  "cli_account.error.profile_not_found", "cli_account.error.needs_relogin",
  "cli_account.error.switch_busy", "cli_account.error.switch_expired",
]);

export interface CliAccountStoreState {
  profiles: CliAccountProfile[];
  live: CliLiveLogin[];
  active: CliAccountActivePointers;
  orphans: CliOrphanSnapshot[];
  backupRoot: string | null;
  fetchError: string | null;
  operationError: string | null;
  loading: boolean;
  hasLoaded: boolean;
  busyByProvider: BusyByProvider;
  lastSwitchResult: CliSwitchResult | null;
  recentlyAdded: Partial<Record<SwitchableCliProvider, string>>;
  noteAdded(profile: CliAccountProfile): void;
  fetch(): Promise<void>;
  capture(provider: SwitchableCliProvider, label?: string): Promise<CliAccountProfile | null>;
  /** `onHold` is told the code when the conversation view held the switch: the sign-in did not change (review F-12). */
  switchTo(
    provider: SwitchableCliProvider, profileId: string, shouldSwitch?: () => boolean, onHold?: (code: string) => void,
  ): Promise<CliSwitchResult | null>;
  switchToForApi(provider: SwitchableCliProvider, profileId: string, deadline: number): Promise<SwitchExecution>;
  remove(provider: SwitchableCliProvider, profileId: string): Promise<boolean>;
  rename(provider: SwitchableCliProvider, profileId: string, label: string): Promise<boolean>;
  resolveOrphan(orphan: CliOrphanSnapshot, action: CliOrphanAction, label?: string): Promise<boolean>;
  /**
   * Reserve a provider for an isolated CLI login. Logins can take minutes, so
   * they must not go through `enqueueMutation` — that queue would block every
   * switch and capture for the whole wait. They borrow `busyByProvider`
   * instead, which is what actually excludes concurrent work per provider.
   */
  setLoginBusy(provider: SwitchableCliProvider, key: string | null): void;
  dismissOperationError(): void;
  dismissSwitchWarnings(): void;
}

const EMPTY_ACTIVE: CliAccountActivePointers = { claude: null, codex: null, grok: null };
const EMPTY_BUSY: BusyByProvider = { claude: null, codex: null, grok: null };

let fetchSeq = 0;
let mutationTail: Promise<void> = Promise.resolve();

/** Bumped by every switch so a pending revert check for an older one is dropped. */
let switchSeq = 0;

/**
 * Verify once, a few seconds later, that the switch is still in effect.
 *
 * A session still running under the previous account rewrites the credential
 * file on its next token refresh, which silently undoes the switch. Nothing in
 * the switch path can prevent that, so the least the app can do is say so
 * instead of leaving the user to discover it from a failing agent.
 */
function scheduleSwitchRevertCheck(
  get: () => CliAccountStoreState,
  provider: SwitchableCliProvider,
  targetIdentityKey: string | null | undefined,
  label: string,
): void {
  if (!targetIdentityKey) return;
  const sequence = ++switchSeq;
  setTimeout(() => {
    if (sequence !== switchSeq) return;
    void get()
      .fetch()
      .then(() => {
        if (sequence !== switchSeq) return;
        if (switchWasReverted(provider, targetIdentityKey, get().live)) {
          useToastStore.getState().pushToast(switchRevertMessage(label), "warning");
        }
      });
  }, SWITCH_REVERT_CHECK_MS);
}

function enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
  const result = mutationTail.then(operation, operation);
  mutationTail = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export const useCliAccountStore = create<CliAccountStoreState>((set, get) => {
  const setBusy = (provider: SwitchableCliProvider, value: string | null) => {
    set((state) => ({ busyByProvider: { ...state.busyByProvider, [provider]: value } }));
  };

  const executeSwitch = async (
    provider: SwitchableCliProvider, profileId: string,
    options: { apiRequest?: boolean; deadline?: number; shouldSwitch?: () => boolean; onHold?: (code: string) => void },
  ): Promise<SwitchExecution> => {
    if (get().busyByProvider[provider] !== null) {
      return { kind: "rejected", error: "cli_account.error.switch_busy" };
    }
    setBusy(provider, profileId);
    try {
      const result = await enqueueMutation(() => {
        if (options.apiRequest && Date.now() >= options.deadline!) {
          return Promise.reject("cli_account.error.switch_expired");
        }
        if (options.shouldSwitch && !options.shouldSwitch()) return Promise.resolve(null);
        return options.apiRequest
          ? switchCliAccount(provider, profileId, true)
          : switchCliAccount(provider, profileId);
      });
      if (!result) return { kind: "cancelled" };
      set({ lastSwitchResult: result });
      const identityMismatch = result.warnings.includes("cli_account.warning.restored_identity_mismatch");
      const metadataNotSaved = result.warnings.includes("cli_account.warning.switch_metadata_not_saved");
      useToastStore.getState().pushToast(
        identityMismatch
          ? `切り替え後のログイン先が「${result.profile.label}」と一致するか確認できません。別のアカウントの可能性があるため、警告とバックアップを確認してください。`
          : metadataNotSaved
            ? `「${result.profile.label}」のログイン情報は反映されましたが、選択履歴を保存できませんでした。警告とバックアップを確認してください。`
          : `「${result.profile.label}」に切り替えました。新しく起動するセッションから反映されます。`,
        identityMismatch || metadataNotSaved ? "warning" : "info",
      );
      await Promise.all([get().fetch(), options.apiRequest
        ? useUsageStore.getState().fetch(false, "account.switch")
        : useUsageStore.getState().fetch(false, undefined, { afterSwitch: true })]);
      scheduleSwitchRevertCheck(get, provider, result.profile.identity_key, result.profile.label);
      return { kind: "switched", result };
    } catch (error) {
      const rawCode = error instanceof Error ? error.message : error;
      const corePrefix = "cli_account.api.core_error:";
      const fromCore = options.apiRequest && typeof rawCode === "string" && rawCode.startsWith(corePrefix);
      const code = fromCore ? (rawCode as string).slice(corePrefix.length) : rawCode;
      if (options.apiRequest && !fromCore && code === "cli_account.result.already_active") {
        return { kind: "already_active", error: code };
      }
      if (options.apiRequest && !fromCore && typeof code === "string" && API_REJECTIONS.has(code)) {
        return { kind: "rejected", error: code };
      }
      const failure = fromCore ? code : error;
      set({ operationError: cliAccountMessage(failure) });
      if (!options.apiRequest && typeof code === "string" && TRIAL_SWITCH_HOLDS.has(code)) options.onHold?.(code);
      await get().fetch();
      return { kind: "failed", error: failure };
    } finally {
      setBusy(provider, null);
    }
  };

  return {
    profiles: [],
    live: [],
    active: EMPTY_ACTIVE,
    orphans: [],
    backupRoot: null,
    fetchError: null,
    operationError: null,
    loading: false,
    hasLoaded: false,
    busyByProvider: EMPTY_BUSY,
    lastSwitchResult: null,
    recentlyAdded: {},
    noteAdded: profile => set(state => ({ recentlyAdded: { ...state.recentlyAdded, [profile.provider]: profile.id } })),

    fetch: async () => {
      const sequence = ++fetchSeq;
      set({ loading: true });
      try {
        const snapshot: CliAccountsSnapshot = await listCliAccounts();
        if (sequence === fetchSeq) {
          set({
            hasLoaded: true,
            profiles: snapshot.profiles,
            live: snapshot.live,
            active: snapshot.active,
            orphans: snapshot.orphans,
            backupRoot: snapshot.backup_root,
            fetchError: null,
            loading: false,
          });
        }
      } catch (error) {
        if (sequence === fetchSeq) {
          set({ fetchError: cliAccountMessage(error), loading: false });
        }
      }
    },

    capture: async (provider, label) => {
      if (get().busyByProvider[provider] !== null) return null;
      const known = get().profiles;
      setBusy(provider, `capture:${provider}`);
      try {
        const profile = await enqueueMutation(() => captureCliAccount(provider, label));
        if (!known.some(item => item.id === profile.id)) get().noteAdded(profile);
        // Refresh usage too: a capture retitles the row (live:* -> profile id),
        // and leaving the usage list on the old ids for up to one poll interval
        // reads as the panel "losing" the account it just registered.
        await Promise.all([get().fetch(), useUsageStore.getState().fetch(false, undefined, { afterSwitch: true })]);
        return profile;
      } catch (error) {
        set({ operationError: cliAccountMessage(error) });
        await get().fetch();
        return null;
      } finally {
        setBusy(provider, null);
      }
    },

    switchTo: async (provider, profileId, shouldSwitch, onHold) => {
      const execution = await executeSwitch(provider, profileId, { shouldSwitch, onHold });
      return execution.kind === "switched" ? execution.result : null;
    },

    switchToForApi: (provider, profileId, deadline) => executeSwitch(provider, profileId, { apiRequest: true, deadline }),

    remove: async (provider, profileId) => {
      if (get().busyByProvider[provider] !== null) return false;
      setBusy(provider, profileId);
      try {
        await enqueueMutation(() => removeCliAccount(profileId));
        await Promise.all([get().fetch(), useUsageStore.getState().fetch(false, undefined, { afterSwitch: true })]);
        return true;
      } catch (error) {
        set({ operationError: cliAccountMessage(error) });
        await get().fetch();
        return false;
      } finally {
        setBusy(provider, null);
      }
    },

    rename: async (provider, profileId, label) => {
      if (get().busyByProvider[provider] !== null) return false;
      setBusy(provider, profileId);
      try {
        await enqueueMutation(() => renameCliAccount(profileId, label));
        await get().fetch();
        return true;
      } catch (error) {
        set({ operationError: cliAccountMessage(error) });
        await get().fetch();
        return false;
      } finally {
        setBusy(provider, null);
      }
    },

    resolveOrphan: async (orphan, action, label) => {
      const provider = orphan.provider;
      if (!provider || get().busyByProvider[provider] !== null) return false;
      const known = get().profiles;
      setBusy(provider, `orphan:${orphan.id}`);
      try {
        const profile = await enqueueMutation(() => resolveCliAccountOrphan(orphan.id, action, label));
        if (profile && !known.some(item => item.id === profile.id)) get().noteAdded(profile);
        await get().fetch();
        return true;
      } catch (error) {
        set({ operationError: cliAccountMessage(error) });
        await get().fetch();
        return false;
      } finally {
        setBusy(provider, null);
      }
    },

    setLoginBusy: (provider, key) => setBusy(provider, key),

    dismissOperationError: () => set({ operationError: null }),
    dismissSwitchWarnings: () =>
      set((state) => ({
        lastSwitchResult: state.lastSwitchResult
          ? { ...state.lastSwitchResult, warnings: [] }
          : null,
      })),
  };
});

export function __resetCliAccountStoreForTests(): void {
  fetchSeq = 0;
  mutationTail = Promise.resolve();
  useCliAccountStore.setState({
    profiles: [],
    live: [],
    active: EMPTY_ACTIVE,
    orphans: [],
    backupRoot: null,
    fetchError: null,
    operationError: null,
    loading: false,
    hasLoaded: false,
    busyByProvider: EMPTY_BUSY,
    lastSwitchResult: null,
    recentlyAdded: {},
  });
}
