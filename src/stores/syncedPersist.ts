import type { StateCreator, StoreApi, StoreMutatorIdentifier } from "zustand/vanilla";
import { persist, type PersistOptions, type PersistStorage, type StorageValue } from "zustand/middleware";
import { invoke } from "@tauri-apps/api/core";
import { isMainWindow } from "../lib/windowContext";

type FieldUpdate = (stored: unknown) => unknown | null;
type StoreUpdate<T> = T | Partial<T> | ((state: T) => T | Partial<T>);

interface KeyLedger {
  seq: number;
  writerStoreId: number;
  latestRaw: string | null;
  latest: StorageValue<Record<string, unknown>> | null;
  knownRaws: Set<string>;
}

interface SyncedPersistCoordinator {
  nextStoreId: number;
  ledgers: Map<string, KeyLedger>;
  externalUpdates: WeakMap<object, (update: () => void) => void>;
  persistedFieldUpdates: WeakMap<object, (key: string, update: FieldUpdate) => void>;
  persistedStateReaders: WeakMap<object, () => Record<string, unknown> | null>;
}

const COORDINATOR_KEY = Symbol.for("mycmux.syncedPersistCoordinator");

function getCoordinator(): SyncedPersistCoordinator {
  const host = globalThis as Record<symbol, SyncedPersistCoordinator | undefined>;
  let coordinator = host[COORDINATOR_KEY];
  if (!coordinator) {
    coordinator = {
      nextStoreId: 0,
      ledgers: new Map(),
      externalUpdates: new WeakMap(),
      persistedFieldUpdates: new WeakMap(),
      persistedStateReaders: new WeakMap(),
    };
    host[COORDINATOR_KEY] = coordinator;
  }
  return coordinator;
}

function getKeyLedger(coordinator: SyncedPersistCoordinator, name: string): KeyLedger {
  let ledger = coordinator.ledgers.get(name);
  if (!ledger) {
    ledger = {
      seq: 0,
      writerStoreId: 0,
      latestRaw: null,
      latest: null,
      knownRaws: new Set(),
    };
    coordinator.ledgers.set(name, ledger);
  }
  return ledger;
}

/** A preference receipt already has an owning writer; update only this window's copy. */
export function applyExternalStoreUpdate<T>(store: Pick<StoreApi<T>, "setState">, state: StoreUpdate<T>): void {
  const apply = getCoordinator().externalUpdates.get(store.setState);
  if (apply) apply(() => store.setState(state));
  else store.setState(state);
}

/** Only main persists automatic changes; explicit user actions keep their normal setters. */
export function applyAutomaticStoreUpdate<T>(store: Pick<StoreApi<T>, "setState">, state: StoreUpdate<T>): void {
  if (isMainWindow()) store.setState(state);
  else applyExternalStoreUpdate(store, state);
}

/** Opt-in field transaction against this window's latest saved value. Null skips the write. */
export function updateSyncedPersistedField<T, K extends keyof T & string>(
  store: Pick<StoreApi<T>, "getState" | "setState">,
  key: K,
  update: (stored: unknown) => T[K] | null,
): void {
  const apply = getCoordinator().persistedFieldUpdates.get(store.setState);
  if (apply) apply(key, update);
  else {
    const next = update(store.getState()[key]);
    if (next !== null) store.setState({ [key]: next } as Partial<T>);
  }
}

/** Read-only snapshot of the latest committed persisted state without mutating unrelated store fields. */
export function readSyncedPersistedState<T>(
  store: Pick<StoreApi<T>, "getState" | "setState">,
): Partial<T> | null {
  const reader = getCoordinator().persistedStateReaders.get(store.setState);
  return reader ? (reader() as Partial<T> | null) : null;
}

// Snapshots must have the same contents as the JSON on disk: no actions or
// shared object references, and no differences caused by object key order.
function snapshot(state: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
}

function cloneStorageValue<V>(value: StorageValue<V>): StorageValue<V> {
  return JSON.parse(JSON.stringify(value)) as StorageValue<V>;
}

function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((value, index) => equal(value, b[index]));
  }
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && equal(left[key], right[key]));
}

/** The existing persist wire format, with field patches and cross-window hydration. */
export function syncedPersist<
  T,
  Mps extends [StoreMutatorIdentifier, unknown][] = [],
  Mcs extends [StoreMutatorIdentifier, unknown][] = [],
  U = T,
>(
  initializer: StateCreator<T, [...Mps, ["zustand/persist", unknown]], Mcs>,
  options: PersistOptions<T, U>,
): StateCreator<T, Mps, [["zustand/persist", U], ...Mcs]> {
  return (set, get, api) => {
    let target: Window, local: Storage;
    try {
      target = window;
      local = target.localStorage;
    } catch {
      // Retain Zustand's unavailable-storage behavior (including SSR).
      return persist(initializer, options)(set, get, api);
    }

    const coordinator = getCoordinator();
    const storeId = ++coordinator.nextStoreId;
    let lastSyncedSeq = getKeyLedger(coordinator, options.name).seq;
    let channel: BroadcastChannel | null = null;
    if ("__TAURI_INTERNALS__" in target && typeof BroadcastChannel === "function") {
      try {
        channel = new BroadcastChannel("mycmux-synced-persist");
        (channel as unknown as { unref?: () => void }).unref?.();
        channel.onmessage = (event: MessageEvent) => {
          const data = event.data as {
            senderId?: number;
            name?: string;
            prevRaw?: string | null;
            savedJson?: string;
            saved?: StorageValue<Record<string, unknown>>;
          } | null;
          if (!data || data.senderId === storeId || data.name !== options.name || typeof data.savedJson !== "string" || !data.saved) return;
          const ledger = getKeyLedger(coordinator, data.name);
          if (typeof data.prevRaw === "string") ledger.knownRaws.add(data.prevRaw);
          ledger.knownRaws.add(data.savedJson);
          ledger.seq += 1;
          ledger.writerStoreId = -1;
          ledger.latestRaw = data.savedJson;
          ledger.latest = cloneStorageValue(data.saved);
        };
      } catch {
        channel = null;
      }
    }

    const readLatest = (name: string): { value: StorageValue<Record<string, unknown>> | null; raw: string | null } => {
      const ledger = getKeyLedger(coordinator, name);
      const seqBeforeRead = ledger.seq;
      const diskRaw = local.getItem(name);
      const interleaved = ledger.seq !== seqBeforeRead;
      const laggingBehindPeer =
        ledger.seq > lastSyncedSeq
        && ledger.writerStoreId !== storeId
        && (diskRaw === null || ledger.knownRaws.has(diskRaw));
      if ((interleaved || laggingBehindPeer) && ledger.latest !== null) {
        return { value: cloneStorageValue(ledger.latest), raw: ledger.latestRaw };
      }
      if (diskRaw !== null) {
        ledger.knownRaws.add(diskRaw);
      }
      const parsed = diskRaw === null ? null : JSON.parse(diskRaw) as StorageValue<Record<string, unknown>>;
      return { value: parsed, raw: diskRaw };
    };

    const recordCommit = (
      name: string,
      prevRaw: string | null,
      savedJson: string,
      saved: StorageValue<Record<string, unknown>>,
    ) => {
      const ledger = getKeyLedger(coordinator, name);
      if (prevRaw !== null) ledger.knownRaws.add(prevRaw);
      ledger.knownRaws.add(savedJson);
      if (ledger.knownRaws.size > 64) {
        const oldest = ledger.knownRaws.values().next().value;
        if (oldest !== undefined && oldest !== savedJson) ledger.knownRaws.delete(oldest);
      }
      ledger.seq += 1;
      ledger.writerStoreId = storeId;
      ledger.latestRaw = savedJson;
      ledger.latest = cloneStorageValue(saved);
      lastSyncedSeq = ledger.seq;
      try {
        channel?.postMessage({ senderId: storeId, name, prevRaw, savedJson, saved });
      } catch {
        // Cross-webview broadcast is best-effort alongside localStorage.
      }
    };

    const project = (state: T) => snapshot(options.partialize ? options.partialize(state) : state);
    let baseline: Record<string, unknown> = {};
    let external = false;
    let hydrating = false;
    const reportMacWrite = (name: string, changed: string[], next: Record<string, unknown>, version: number) => {
      if (typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform)
        && "__TAURI_INTERNALS__" in target) {
        const patch: Record<string, unknown> = {}, removed: string[] = [];
        for (const key of changed) {
          if (Object.prototype.hasOwnProperty.call(next, key)) patch[key] = next[key];
          else removed.push(key);
        }
        void invoke("note_preference_write", { name, patch, removed, version })
          .catch((error) => console.warn("[settings-flush] Could not report a preference write:", error));
      }
    };
    const storage: PersistStorage<U> = {
      getItem(name) {
        const raw = local.getItem(name);
        const ledger = getKeyLedger(coordinator, name);
        if (raw !== null) ledger.knownRaws.add(raw);
        if (raw === ledger.latestRaw) lastSyncedSeq = ledger.seq;
        const value = raw === null ? null : JSON.parse(raw) as StorageValue<U>;
        // A migration writes before its completion callback. Compare it with
        // the old serialized state so the existing migrate/version contract stays intact.
        if (value) baseline = snapshot(value.state);
        return value;
      },
      setItem(name, value) {
        const next = snapshot(value.state);
        if (external || (hydrating && !isMainWindow())) {
          baseline = next;
          return;
        }
        const changed = [...new Set([...Object.keys(baseline), ...Object.keys(next)])]
          .filter((key) => !equal(baseline[key], next[key]));
        const { value: latestRecord, raw: prevRaw } = readLatest(name);
        const latest = latestRecord as StorageValue<U> | null;
        if (!changed.length && (!latest || latest.version === value.version)) return;
        const merged = latest ? { ...(latest.state as Record<string, unknown>) } : { ...next };
        for (const key of changed) {
          if (Object.prototype.hasOwnProperty.call(next, key)) merged[key] = next[key];
          else delete merged[key];
        }
        const saved = { ...latest, state: merged, version: value.version };
        // Content equality also avoids writes when another window already
        // saved this change; rehydration itself never starts a write loop.
        if (!latest || !equal(latest, saved)) {
          const savedJson = JSON.stringify(saved);
          local.setItem(name, savedJson);
          recordCommit(name, prevRaw, savedJson, saved as StorageValue<Record<string, unknown>>);
          // macOS localStorage returns before WebKit commits its SQLite file.
          // Report only the fields this window wrote; the native exit worker
          // waits for these values on disk, without becoming another writer.
          reportMacWrite(name, changed, next, value.version ?? 0);
        }
        // The local store can still be stale. Using merged here would make its
        // next unrelated edit appear to change the foreign fields back again.
        baseline = next;
      },
      removeItem: (name) => {
        local.removeItem(name);
        const ledger = getKeyLedger(coordinator, name);
        ledger.seq += 1;
        ledger.writerStoreId = storeId;
        ledger.latestRaw = null;
        ledger.latest = null;
        ledger.knownRaws.clear();
        lastSyncedSeq = ledger.seq;
      },
    };

    const state = persist(initializer, {
      ...options,
      storage,
      onRehydrateStorage(current) {
        hydrating = true;
        baseline = project(current);
        const after = options.onRehydrateStorage?.(current);
        return (hydrated, error) => {
          hydrating = false;
          if (hydrated !== undefined) baseline = project(hydrated);
          after?.(hydrated, error);
        };
      },
    })(set, get, api);
    // Covers skipHydration and unavailable/corrupt stored data too.
    baseline = project(state);
    coordinator.externalUpdates.set(api.setState, (update) => {
      const previous = external;
      external = true;
      try { update(); } finally { external = previous; }
    });
    coordinator.persistedFieldUpdates.set(api.setState, (key, update) => {
      const { value: latest, raw: prevRaw } = readLatest(options.name);
      const stored = latest ? latest.state[key] : (get() as Record<string, unknown>)[key];
      const next = update(stored);
      if (next === null) return;
      const projected = project({ ...(get() as object), [key]: next } as T);
      const merged = latest ? { ...latest.state } : { ...projected };
      if (Object.prototype.hasOwnProperty.call(projected, key)) merged[key] = projected[key];
      else delete merged[key];
      const version = options.version ?? 0;
      const saved = { ...latest, state: merged, version };
      if (!latest || !equal(latest, saved)) {
        const savedJson = JSON.stringify(saved);
        local.setItem(options.name, savedJson);
        recordCommit(options.name, prevRaw, savedJson, saved);
        reportMacWrite(options.name, [key], projected, version);
      }
      const previous = external;
      external = true;
      try { api.setState({ [key]: next } as Partial<T>); } finally { external = previous; }
    });
    coordinator.persistedStateReaders.set(api.setState, () => {
      const { value } = readLatest(options.name);
      return value ? snapshot(value.state) : null;
    });
    const persistence = api as typeof api & { persist: { rehydrate(): void | Promise<void> } };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== options.name || (event.storageArea && event.storageArea !== local)) return;
      // Read the current value, rather than an older queued event's newValue.
      // Zustand 5 hydrates through its original set(), bypassing persistence.
      void persistence.persist.rehydrate();
    };
    target.addEventListener("storage", onStorage);
    import.meta.hot?.dispose(() => {
      target.removeEventListener("storage", onStorage);
      channel?.close();
    });
    return state;
  };
}
