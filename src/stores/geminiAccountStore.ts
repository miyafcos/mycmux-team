import { create } from "zustand";
import {
  listGeminiAccounts,
  removeGeminiAccount,
  renameGeminiAccount,
  switchGeminiAccount,
  type GeminiProfile,
  type GeminiLive,
  type GeminiSwitchResult,
} from "../lib/geminiAccounts";

interface GeminiAccountState {
  profiles: GeminiProfile[];
  live: GeminiLive | null;
  supported: boolean;
  busy: string | null;
  error: unknown;
  lastSwitch: GeminiSwitchResult | null;
  /** Resolves false when the list could not be read. */
  fetch: () => Promise<boolean>;
  switchTo: (profileId: string) => Promise<boolean>;
  remove: (profileId: string) => Promise<boolean>;
  rename: (profileId: string, label: string) => Promise<boolean>;
  dismissError: () => void;
}

let fetching: Promise<boolean> | null = null;

/** A list that starts after the change: an in-flight one may predate it. */
async function freshList(get: () => GeminiAccountState): Promise<void> {
  while (fetching) await fetching;
  await get().fetch();
}

export const useGeminiAccountStore = create<GeminiAccountState>((set, get) => ({
  profiles: [],
  live: null,
  supported: false,
  busy: null,
  error: null,
  lastSwitch: null,
  fetch: () => {
    // Listing also saves the signed-in account's newest login, so overlapping
    // calls would only repeat that work.
    fetching ??= listGeminiAccounts()
      .then(accounts => { set({ profiles: accounts.profiles, live: accounts.live, supported: accounts.supported }); return true; })
      .catch(error => { set({ error }); return false; })
      .finally(() => { fetching = null; });
    return fetching;
  },
  switchTo: async profileId => {
    if (get().busy) return false;
    set({ busy: profileId, error: null });
    try {
      const result = await switchGeminiAccount(profileId);
      set({ lastSwitch: result });
      return true;
    } catch (error) {
      set({ error });
      return false;
    } finally {
      set({ busy: null });
      await freshList(get);
    }
  },
  remove: async profileId => {
    if (get().busy) return false;
    set({ busy: profileId, error: null });
    try {
      await removeGeminiAccount(profileId);
      return true;
    } catch (error) {
      set({ error });
      return false;
    } finally {
      set({ busy: null });
      await freshList(get);
    }
  },
  rename: async (profileId, label) => {
    if (get().busy) return false;
    set({ busy: profileId, error: null });
    try {
      await renameGeminiAccount(profileId, label);
      return true;
    } catch (error) {
      set({ error });
      return false;
    } finally {
      set({ busy: null });
      await freshList(get);
    }
  },
  dismissError: () => set({ error: null }),
}));

export function __resetGeminiAccountStoreForTests(): void {
  fetching = null;
  useGeminiAccountStore.setState({ profiles: [], live: null, supported: false, busy: null, error: null, lastSwitch: null });
}
