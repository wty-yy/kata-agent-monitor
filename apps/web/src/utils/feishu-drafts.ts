export const FEISHU_DRAFTS_STORAGE_KEY = 'am-feishu-drafts-v1';
export const FEISHU_DRAFTS_MAX_ENTRIES = 50;

export interface FeishuDraftEntry {
  text: string;
  updatedAt: number;
}

export type FeishuDraftMap = Record<string, FeishuDraftEntry>;

function resolveStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Private browsing or blocked storage access
  }
  return null;
}

export function readFeishuDraftMap(storage?: Storage | null): FeishuDraftMap {
  const store = resolveStorage(storage);
  if (!store) return {};
  try {
    const raw = store.getItem(FEISHU_DRAFTS_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: FeishuDraftMap = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || !val || typeof val !== 'object' || Array.isArray(val)) continue;
      const entry = val as { text?: unknown; updatedAt?: unknown };
      if (typeof entry.text !== 'string' || !entry.text.trim()) continue;
      const updatedAt =
        typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt)
          ? entry.updatedAt
          : 0;
      result[key] = { text: entry.text, updatedAt };
    }
    return result;
  } catch {
    return {};
  }
}

function pruneDraftMap(map: FeishuDraftMap, maxEntries: number, keepKey?: string): FeishuDraftMap {
  const keys = Object.keys(map);
  if (keys.length <= maxEntries) return map;

  const sorted = keys.sort((a, b) => {
    if (keepKey && a === keepKey) return -1;
    if (keepKey && b === keepKey) return 1;
    return (map[b]?.updatedAt ?? 0) - (map[a]?.updatedAt ?? 0);
  });

  const pruned: FeishuDraftMap = {};
  for (const k of sorted.slice(0, Math.max(0, maxEntries))) {
    pruned[k] = map[k];
  }
  return pruned;
}

function persistDraftMap(store: Storage, map: FeishuDraftMap, keepKey?: string): void {
  const keys = Object.keys(map);
  try {
    if (keys.length === 0) {
      store.removeItem(FEISHU_DRAFTS_STORAGE_KEY);
      return;
    }
    const bounded = pruneDraftMap(map, FEISHU_DRAFTS_MAX_ENTRIES, keepKey);
    store.setItem(FEISHU_DRAFTS_STORAGE_KEY, JSON.stringify(bounded));
  } catch {
    // Handle QuotaExceededError gracefully by trimming older drafts down to a smaller subset
    try {
      const fallbackMax = Math.max(1, Math.floor(FEISHU_DRAFTS_MAX_ENTRIES / 5));
      const trimmed = pruneDraftMap(map, fallbackMax, keepKey);
      store.setItem(FEISHU_DRAFTS_STORAGE_KEY, JSON.stringify(trimmed));
    } catch {
      // Storage unavailable or completely full — ignore silently
    }
  }
}

export function readFeishuDraft(paneKey: string, storage?: Storage | null): string {
  if (!paneKey) return '';
  const map = readFeishuDraftMap(storage);
  return map[paneKey]?.text ?? '';
}

export function writeFeishuDraft(
  paneKey: string,
  text: string,
  storage?: Storage | null,
  now?: number,
): void {
  if (!paneKey) return;
  const store = resolveStorage(storage);
  if (!store) return;

  const map = readFeishuDraftMap(store);
  if (!text.trim()) {
    if (!(paneKey in map)) return;
    delete map[paneKey];
    persistDraftMap(store, map);
    return;
  }

  map[paneKey] = {
    text,
    updatedAt: typeof now === 'number' && Number.isFinite(now) ? now : Date.now(),
  };
  persistDraftMap(store, map, paneKey);
}

export function clearFeishuDraft(paneKey: string, storage?: Storage | null): void {
  if (!paneKey) return;
  const store = resolveStorage(storage);
  if (!store) return;

  const map = readFeishuDraftMap(store);
  if (!(paneKey in map)) return;
  delete map[paneKey];
  persistDraftMap(store, map);
}
