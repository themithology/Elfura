// Per-stream subtitle sync memory. Viewers dial an offset once per provider
// and language; the player then re-applies it automatically on the next
// episode instead of forcing everyone through the settings drawer again.

export interface SubSyncStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const SUB_SYNC_STORAGE_KEY = 'elfura:subsync:v1';
/** Bound the memory so long-lived embeds cannot grow localStorage forever. */
export const SUB_SYNC_MAX_ENTRIES = 40;

export function subSyncKey(
  sourceId: string,
  track: { lang: string; url?: string },
): string {
  let host = '';
  try {
    if (track.url) host = new URL(track.url).host;
  } catch { /* relative or unparsable sidecar URL — language still identifies it */ }
  return `${sourceId}::${host}::${track.lang}`;
}

export function loadSubSyncMap(storage: SubSyncStorage | null): Record<string, number> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(SUB_SYNC_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value)) map[key] = value;
    }
    return map;
  } catch {
    return {};
  }
}

export function learnSubtitleOffset(
  storage: SubSyncStorage | null,
  key: string,
  offsetSec: number,
): void {
  if (!storage || !key || !Number.isFinite(offsetSec)) return;
  try {
    const map = loadSubSyncMap(storage);
    map[key] = offsetSec;
    const entries = Object.entries(map);
    // Oldest-first eviction: re-learning refreshes a key's recency implicitly
    // because it is rewritten on every learn.
    const trimmed = entries.length > SUB_SYNC_MAX_ENTRIES
      ? entries.slice(entries.length - SUB_SYNC_MAX_ENTRIES)
      : entries;
    storage.setItem(SUB_SYNC_STORAGE_KEY, JSON.stringify(Object.fromEntries(trimmed)));
  } catch {
    // Quota or privacy-mode failures must never affect playback.
  }
}

export function recallSubtitleOffset(
  storage: SubSyncStorage | null,
  key: string,
): number | null {
  const map = loadSubSyncMap(storage);
  const value = map[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
