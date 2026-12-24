// Per user, plugin and version: whether What's New still shows. The plugin app context has no user id, so the caller names the user
// (default: this browser profile). Storage is an adapter: browser storage by default, a server store behind the same interface.
import { entryFor, type Changelog, type ChangelogEntry } from './changelog.js';

export interface StorageAdapter {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export interface Scope {
  pluginId: string;
  /** Who is looking. Two people on one machine get their own dismissals; omit it for "this browser profile". */
  userKey?: string;
}

const PREFIX = 'qwickapps.whats-new';

/** One key per user, plugin and version: dismissing one never hides another. */
export function dismissKey(scope: Scope, version: string): string {
  return [PREFIX, encodeURIComponent(scope.userKey ?? 'local'), encodeURIComponent(scope.pluginId), encodeURIComponent(version)].join(':');
}

export function isDismissed(storage: StorageAdapter, scope: Scope, version: string): boolean {
  return storage.get(dismissKey(scope, version)) !== null;
}

export function dismiss(storage: StorageAdapter, scope: Scope, version: string, now: () => number = Date.now): void {
  storage.set(dismissKey(scope, version), String(now()));
}

/** The entry to show on landing: the installed version's, unless this user already dismissed that version. */
export function toShow(storage: StorageAdapter, scope: Scope, changelog: Changelog, installedVersion: string): ChangelogEntry | null {
  const entry = entryFor(changelog, installedVersion);
  if (!entry) return null;
  return isDismissed(storage, scope, installedVersion) ? null : entry;
}

const visitMemory = new Map<string, string>(); // shared by every adapter in this page: blocked storage still lasts for the visit

/** The page's localStorage, or undefined when there is none or reading it throws (a blocked-storage SecurityError). */
function pageStorage(): Pick<Storage, 'getItem' | 'setItem'> | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

/** Browser storage as an adapter that never throws: blocked or missing storage lasts for the visit instead. */
export function browserStorage(store?: Pick<Storage, 'getItem' | 'setItem'>): StorageAdapter {
  return {
    get(key) {
      try {
        const s = store ?? pageStorage();
        // Working storage is the truth; a value it refused to take (a write that threw) is still in this visit's memory.
        if (s) return s.getItem(key) ?? visitMemory.get(key) ?? null;
      } catch {
        /* fall through to the visit's memory */
      }
      return visitMemory.get(key) ?? null;
    },
    set(key, value) {
      try {
        const s = store ?? pageStorage();
        if (s) return void s.setItem(key, value);
      } catch {
        /* blocked storage: kept in memory for this visit */
      }
      visitMemory.set(key, value);
    },
  };
}

/** An in-memory adapter for tests and servers. */
export function memoryStorage(initial: Record<string, string> = {}): StorageAdapter & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return { data, get: (k) => data.get(k) ?? null, set: (k, v) => void data.set(k, v) };
}
