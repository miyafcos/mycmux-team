import type { StateCreator, StoreApi, StoreMutatorIdentifier } from "zustand/vanilla";
import { persist, type PersistOptions, type PersistStorage, type StorageValue } from "zustand/middleware";
import { invoke } from "@tauri-apps/api/core";
import { isMainWindow, windowLabel } from "../lib/windowContext";

type FieldUpdate = (stored: unknown) => unknown | null;
interface FieldTransaction { item?: string; confirmed?: unknown }
type StoreUpdate<T> = T | Partial<T> | ((state: T) => T | Partial<T>);

interface KeyLedger {
  seq: number;
  writerStoreId: number;
  latestRaw: string | null;
  latest: StorageValue<Record<string, unknown>> | null;
  /** Short fingerprints (never whole settings texts) of recently seen saved values. */
  knownRaws: Set<string>;
}

/**
 * One field this window changed in a save. Another window that wrote without
 * having seen the save can put the old value back; the intent lets this window
 * apply the same change again on top of that window's save.
 */
interface Intent {
  key: string;
  item?: string;
  /** Opt-in field transaction: idempotent, item-level (null = nothing to write). */
  update?: FieldUpdate;
  /** Whole-field replacement (or removal) for a plain store update. */
  value?: unknown;
  remove?: boolean;
}

interface CommitGroup {
  /** Fingerprints of this save and the saves known to descend from it. */
  lineage: Set<string>;
  intents: Intent[];
  at: number;
}

const KNOWN_RAW_LIMIT = 64;
const PENDING_GROUP_LIMIT = 16;
const PENDING_GROUP_TTL_MS = 120_000;

/** 53-bit string hash plus length: enough to recognise a saved text without keeping it. */
function fingerprint(raw: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${raw.length}:${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}`;
}

function backUpUnreadable(local: Storage, name: string, raw: string): boolean {
  const key = `${name}.unreadable.${fingerprint(raw)}`;
  try {
    const existing = local.getItem(key);
    if (existing !== null) return existing === raw;
    local.setItem(key, raw);
    return local.getItem(key) === raw;
  } catch {
    return false;
  }
}

/** Remember a saved text by fingerprint; the set never grows past the limit on any path. */
function rememberRaw(ledger: KeyLedger, raw: string | null): void {
  if (raw === null) return;
  const print = fingerprint(raw);
  ledger.knownRaws.delete(print);
  ledger.knownRaws.add(print);
  while (ledger.knownRaws.size > KNOWN_RAW_LIMIT) {
    const oldest = ledger.knownRaws.values().next().value;
    if (oldest === undefined || oldest === print) break;
    ledger.knownRaws.delete(oldest);
  }
}

interface SyncedPersistCoordinator {
  nextStoreId: number;
  unreadableNotified: boolean;
  ledgers: Map<string, KeyLedger>;
  externalUpdates: WeakMap<object, (update: () => void) => void>;
  persistedFieldUpdates: WeakMap<object, (key: string, update: FieldUpdate, transaction?: FieldTransaction) => void>;
  persistedStateReaders: WeakMap<object, () => Record<string, unknown> | null>;
}

const COORDINATOR_KEY = Symbol.for("mycmux.syncedPersistCoordinator");

function getCoordinator(): SyncedPersistCoordinator {
  const host = globalThis as Record<symbol, SyncedPersistCoordinator | undefined>;
  let coordinator = host[COORDINATOR_KEY];
  if (!coordinator) {
    coordinator = {
      nextStoreId: 0,
      unreadableNotified: false,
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
  transaction?: FieldTransaction,
): void {
  const apply = getCoordinator().persistedFieldUpdates.get(store.setState);
  if (apply) apply(key, update, transaction);
  else {
    const next = update(store.getState()[key]);
    if (next !== null) store.setState({ [key]: next } as Partial<T>);
  }
}

type WriterRequest = { writer: string; action: string; value: unknown; id: string };
type WriterAction = (value: unknown, confirmed?: unknown) => boolean;
type WriterReceipt = { writer: string; status: "waiting" | "apply" | "done" | "failed" | "expired"; value?: boolean; list?: unknown[] | null };
const writerRoutes = new WeakMap<object, {
  label?: string;
  actions: Map<string, WriterAction>;
  submit: (action: string, value: unknown) => Promise<boolean>;
}>();

// The existing persistence owner writes the field and publishes its receipt before confirming an edit.
export function settingsWriterAction<A>(store: object, name: string, apply: (value: A, confirmed?: unknown) => boolean): (value: A) => Promise<boolean> {
  const route = writerRoutes.get(store);
  if (!route) return async value => apply(value);
  route.label ??= windowLabel();
  route.actions.set(name, apply as WriterAction);
  return value => route.submit(name, value);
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
  options: PersistOptions<T, U> & { onUnreadableSaved?: (result: "backedUp" | "backupFailed") => void },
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
    // storeId counts per WebView, so two windows both own "store 1". The
    // notice sender id must differ between windows or each drops the other's.
    const senderId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${storeId}`;
    let lastSyncedSeq = getKeyLedger(coordinator, options.name).seq;
    let groups: CommitGroup[] = [];
    // Late-bound: the notice handler is installed before the store exists.
    let findLostIntents: (
      prevRaw: string | null | undefined,
      savedJson: string,
      saved: StorageValue<Record<string, unknown>>,
      changed: string[] | undefined,
    ) => CommitGroup[] = () => [];
    let repairLostIntents: (
      savedJson: string,
      saved: StorageValue<Record<string, unknown>>,
      lost: CommitGroup[],
    ) => void = () => undefined;
    let channel: BroadcastChannel | null = null;
    const actions = new Map<string, WriterAction>();
    const wakeups = new Map<string, () => void>();
    let nextRequest = 0;
    const receipt = (op: string, id: string, detail: Record<string, unknown> = {}) =>
      invoke<WriterReceipt>("settings_writer_window", { receipt: { op, id, ...detail } });
    const applyRequest = async ({ writer, id, action, value }: WriterRequest) => {
      const handler = actions.get(action);
      if (!handler || writerRoutes.get(api)?.label !== writer) return;
      const begin = await receipt("begin", id);
      if (begin.status !== "apply") return;
      let result: boolean | null = null;
      let list: unknown = null;
      try {
        result = handler(value, begin.list ?? undefined);
        list = (get() as Record<string, unknown>).savedClaudeLaunches;
      } catch {
        result = null;
      } finally {
        await receipt("finish", id, { result, list });
        wakeups.get(id)?.();
        channel?.postMessage({ senderId, name: options.name, completed: id });
      }
    };
    const submit = async (action: string, value: unknown) => {
      const id = `${senderId}/${++nextRequest}`;
      let current = await receipt("open", id);
      for (;;) {
        if (current.status === "done") return current.value === true;
        if (current.status === "failed" || current.status === "expired") throw new Error("Settings writer could not save");
        const message = { writer: current.writer, action, value, id };
        if (current.writer === writerRoutes.get(api)?.label) {
          await applyRequest(message);
        } else {
          channel?.postMessage({ senderId, name: options.name, request: message });
        }
        current = await receipt("poll", id);
        if (current.status === "waiting") {
          // Only the process-wide receipt can report failure or authorize a late request.
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 250);
            wakeups.set(id, () => { clearTimeout(timer); resolve(); });
          });
          wakeups.delete(id);
          current = await receipt("poll", id);
        }
      }
    };
    if ("__TAURI_INTERNALS__" in target) writerRoutes.set(api, { actions, submit });
    if ("__TAURI_INTERNALS__" in target && typeof BroadcastChannel === "function") {
      try {
        channel = new BroadcastChannel("mycmux-synced-persist");
        (channel as unknown as { unref?: () => void }).unref?.();
        channel.onmessage = (event: MessageEvent) => {
          const data = event.data as {
            request?: WriterRequest;
            completed?: string;
            senderId?: string;
            name?: string;
            prevRaw?: string | null;
            savedJson?: string;
            saved?: StorageValue<Record<string, unknown>>;
            changed?: string[];
          } | null;
          if (!data || data.senderId === senderId || data.name !== options.name) return;
          if (data.completed) { wakeups.get(data.completed)?.(); return; }
          if (data.request) {
            const request = data.request;
            void applyRequest(request).catch(() => wakeups.get(request.id)?.());
            return;
          }
          if (typeof data.savedJson !== "string" || !data.saved) return;
          const lost = findLostIntents(data.prevRaw, data.savedJson, data.saved, data.changed);
          const ledger = getKeyLedger(coordinator, data.name);
          if (typeof data.prevRaw === "string") rememberRaw(ledger, data.prevRaw);
          rememberRaw(ledger, data.savedJson);
          ledger.seq += 1;
          ledger.writerStoreId = -1;
          ledger.latestRaw = data.savedJson;
          ledger.latest = cloneStorageValue(data.saved);
          if (lost.length) repairLostIntents(data.savedJson, data.saved, lost);
        };
      } catch {
        channel = null;
      }
    }

    // A verified backup permits the next write to start with no saved state.
    // An undefined result means the original must stay untouched.
    const readSaved = (name: string) => {
      const diskRaw = local.getItem(name);
      if (diskRaw === null) return { value: null, diskRaw };
      try {
        const value = JSON.parse(diskRaw) as StorageValue<Record<string, unknown>>;
        return { value, diskRaw };
      } catch {
        const backedUp = backUpUnreadable(local, name, diskRaw);
        if (options.onUnreadableSaved && !coordinator.unreadableNotified) {
          coordinator.unreadableNotified = true;
          options.onUnreadableSaved(backedUp ? "backedUp" : "backupFailed");
        }
        return backedUp ? { value: null, diskRaw, backedUp } : undefined;
      }
    };

    const readLatest = (name: string) => {
      const ledger = getKeyLedger(coordinator, name);
      const seqBeforeRead = ledger.seq;
      const disk = readSaved(name);
      if (!disk) return undefined;
      const { value, diskRaw } = disk;
      const interleaved = ledger.seq !== seqBeforeRead;
      const laggingBehindPeer =
        ledger.seq > lastSyncedSeq
        && ledger.writerStoreId !== storeId
        && (diskRaw === null || ledger.knownRaws.has(fingerprint(diskRaw)));
      if ((interleaved || laggingBehindPeer) && ledger.latest !== null) {
        return { value: cloneStorageValue(ledger.latest), raw: ledger.latestRaw };
      }
      rememberRaw(ledger, diskRaw);
      // Only a readable save can be sent to peers as the predecessor of a write.
      return { value, raw: disk.backedUp ? null : diskRaw };
    };

    const recordCommit = (
      name: string,
      prevRaw: string | null,
      savedJson: string,
      saved: StorageValue<Record<string, unknown>>,
      intents: Intent[],
      inherited?: Set<string>,
    ) => {
      const ledger = getKeyLedger(coordinator, name);
      rememberRaw(ledger, prevRaw);
      rememberRaw(ledger, savedJson);
      ledger.seq += 1;
      ledger.writerStoreId = storeId;
      ledger.latestRaw = savedJson;
      ledger.latest = cloneStorageValue(saved);
      lastSyncedSeq = ledger.seq;
      // Only a window with peers needs to remember what it changed.
      if (channel && intents.length) {
        const now = Date.now();
        groups = groups.filter((group) => now - group.at < PENDING_GROUP_TTL_MS);
        // An item's most recent edit supersedes its earlier add/remove intent.
        for (const intent of intents) {
          if (intent.item === undefined) continue;
          for (const group of groups) {
            group.intents = group.intents.filter(old => old.key !== intent.key || old.item !== intent.item);
          }
        }
        groups = groups.filter(group => group.intents.length);
        groups.push({ lineage: new Set([...(inherited ?? []), fingerprint(savedJson)]), intents, at: now });
        if (groups.length > PENDING_GROUP_LIMIT) groups = groups.slice(-PENDING_GROUP_LIMIT);
      }
      try {
        channel?.postMessage({
          senderId, name, prevRaw, savedJson, saved, changed: intents.map((intent) => intent.key),
        });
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
        const disk = readSaved(name);
        if (!disk) return null;
        const { value, diskRaw } = disk;
        const ledger = getKeyLedger(coordinator, name);
        rememberRaw(ledger, diskRaw);
        if (diskRaw === ledger.latestRaw) lastSyncedSeq = ledger.seq;
        // A migration writes before its completion callback. Compare it with
        // the old serialized state so the existing migrate/version contract stays intact.
        if (value) baseline = snapshot(value.state);
        return value as StorageValue<U> | null;
      },
      setItem(name, value) {
        const next = snapshot(value.state);
        if (external || (hydrating && !isMainWindow())) {
          baseline = next;
          return;
        }
        const changed = [...new Set([...Object.keys(baseline), ...Object.keys(next)])]
          .filter((key) => !equal(baseline[key], next[key]));
        const read = readLatest(name);
        if (!read) return;
        const { value: latest, raw: prevRaw } = read;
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
          recordCommit(name, prevRaw, savedJson, saved as StorageValue<Record<string, unknown>>,
            changed.map((key): Intent => (Object.prototype.hasOwnProperty.call(next, key)
              ? { key, value: next[key] } : { key, remove: true })));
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
        groups = [];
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
    coordinator.persistedFieldUpdates.set(api.setState, (key, update, transaction) => {
      const read = readLatest(options.name);
      if (!read) {
        // A writer receipt may confirm an edit only after the original is safe.
        if (transaction) throw new Error("Unreadable settings could not be backed up");
        return;
      }
      const { value: latest, raw: prevRaw } = read;
      const stored = latest ? latest.state[key] : (get() as Record<string, unknown>)[key];
      const base = transaction?.confirmed ?? stored;
      const edited = update(base);
      if (edited === null && equal(base, stored) && equal(base, (get() as Record<string, unknown>)[key])) return;
      const next = edited ?? base;
      const projected = project({ ...(get() as object), [key]: next } as T);
      const merged = latest ? { ...latest.state } : { ...projected };
      if (Object.prototype.hasOwnProperty.call(projected, key)) merged[key] = projected[key];
      else delete merged[key];
      const version = options.version ?? 0;
      const saved = { ...latest, state: merged, version };
      if (!latest || !equal(latest, saved)) {
        const savedJson = JSON.stringify(saved);
        local.setItem(options.name, savedJson);
        recordCommit(options.name, prevRaw, savedJson, saved,
          edited === null ? [] : [{ key, update, item: transaction?.item }]);
        reportMacWrite(options.name, [key], projected, version);
      }
      const previous = external;
      external = true;
      try { api.setState({ [key]: next } as Partial<T>); } finally { external = previous; }
    });
    coordinator.persistedStateReaders.set(api.setState, () => {
      const value = readLatest(options.name)?.value;
      return value ? snapshot(value.state) : null;
    });
    const persistence = api as typeof api & { persist: { rehydrate(): void | Promise<void> } };
    const hasKey = (state: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(state, key);
    const isReflected = (intent: Intent, state: Record<string, unknown>, changed: string[] | undefined) => {
      const current = state[intent.key];
      if (intent.update) {
        try {
          const next = intent.update(current);
          return next === null || equal(next, current);
        } catch {
          return true;
        }
      }
      // The peer deliberately changed this field itself: its value stands.
      if (changed?.includes(intent.key)) return true;
      return intent.remove ? !hasKey(state, intent.key) : equal(current, intent.value);
    };
    // A save from another window that did not start from our save and does not
    // contain our change: that window wrote from a stale read.
    findLostIntents = (prevRaw, savedJson, saved, changed) => {
      if (!groups.length) return [];
      const prevPrint = typeof prevRaw === "string" ? fingerprint(prevRaw) : null;
      const savedPrint = fingerprint(savedJson);
      const lost: CommitGroup[] = [];
      groups = groups.filter((group) => {
        if (prevPrint !== null && group.lineage.has(prevPrint)) return false; // it started from our save
        const missing = group.intents.filter((intent) => !isReflected(intent, saved.state, changed));
        if (!missing.length) {
          group.lineage.add(savedPrint);
          return true;
        }
        lost.push({ ...group, intents: missing });
        return false;
      });
      return lost;
    };
    repairLostIntents = (savedJson, saved, lost) => {
      const state: Record<string, unknown> = { ...saved.state };
      const intents: Intent[] = [];
      const lineage = new Set<string>();
      for (const group of lost) {
        for (const print of group.lineage) lineage.add(print);
        for (const intent of group.intents) {
          let applied = false;
          if (intent.update) {
            const next = intent.update(state[intent.key]);
            if (next !== null) {
              const projected = project({ ...(get() as object), [intent.key]: next } as T);
              if (hasKey(projected, intent.key)) state[intent.key] = projected[intent.key];
              else delete state[intent.key];
              applied = true;
            }
          } else if (intent.remove) {
            delete state[intent.key];
            applied = true;
          } else {
            state[intent.key] = JSON.parse(JSON.stringify(intent.value));
            applied = true;
          }
          if (applied) intents.push(intent);
        }
      }
      const repaired = { ...saved, state };
      if (!intents.length || equal(saved, repaired)) return;
      // A queued peer save may predate damage to the current disk copy.
      if (!readSaved(options.name)) return;
      const repairedJson = JSON.stringify(repaired);
      local.setItem(options.name, repairedJson);
      recordCommit(options.name, savedJson, repairedJson, repaired, intents, lineage);
      reportMacWrite(options.name, intents.map((intent) => intent.key), state, repaired.version ?? 0);
      void persistence.persist.rehydrate();
    };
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
