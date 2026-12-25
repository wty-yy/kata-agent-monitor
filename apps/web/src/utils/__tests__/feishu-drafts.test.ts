import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FEISHU_DRAFTS_MAX_ENTRIES,
  FEISHU_DRAFTS_STORAGE_KEY,
  clearFeishuDraft,
  readFeishuDraft,
  readFeishuDraftMap,
  writeFeishuDraft,
} from '../feishu-drafts';

function createMemoryStorage(options?: { throwOnSet?: boolean; failOnce?: boolean }): Storage {
  const data = new Map<string, string>();
  let failedOnce = false;
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      if (options?.throwOnSet) {
        throw new Error('QuotaExceededError');
      }
      if (options?.failOnce && !failedOnce) {
        failedOnce = true;
        throw new Error('QuotaExceededError');
      }
      data.set(key, value);
    },
  };
}

test('persists and isolates unsent drafts per conversation key', () => {
  const storage = createMemoryStorage();
  writeFeishuDraft('local::feishu:A', 'draft for A', storage, 1000);
  writeFeishuDraft('local::feishu:B', 'draft for B\nline 2', storage, 2000);

  assert.equal(readFeishuDraft('local::feishu:A', storage), 'draft for A');
  assert.equal(readFeishuDraft('local::feishu:B', storage), 'draft for B\nline 2');
  assert.equal(readFeishuDraft('local::feishu:C', storage), '');

  clearFeishuDraft('local::feishu:A', storage);
  assert.equal(readFeishuDraft('local::feishu:A', storage), '');
  assert.equal(readFeishuDraft('local::feishu:B', storage), 'draft for B\nline 2');
});

test('deletes draft entry when emptied or whitespace-only', () => {
  const storage = createMemoryStorage();
  writeFeishuDraft('local::feishu:A', 'hello', storage, 1000);
  assert.equal(readFeishuDraft('local::feishu:A', storage), 'hello');

  writeFeishuDraft('local::feishu:A', '   \n\t  ', storage, 1100);
  assert.equal(readFeishuDraft('local::feishu:A', storage), '');
  assert.equal(storage.getItem(FEISHU_DRAFTS_STORAGE_KEY), null);
});

test('caps stored drafts to LRU 50 entries keeping newest updates', () => {
  const storage = createMemoryStorage();
  for (let i = 0; i < FEISHU_DRAFTS_MAX_ENTRIES + 12; i += 1) {
    writeFeishuDraft(`local::feishu:chat-${i}`, `msg-${i}`, storage, 1000 + i);
  }
  const map = readFeishuDraftMap(storage);
  assert.equal(Object.keys(map).length, FEISHU_DRAFTS_MAX_ENTRIES);
  assert.equal(readFeishuDraft('local::feishu:chat-0', storage), '');
  assert.equal(readFeishuDraft('local::feishu:chat-11', storage), '');
  assert.equal(readFeishuDraft('local::feishu:chat-12', storage), 'msg-12');
  assert.equal(
    readFeishuDraft(`local::feishu:chat-${FEISHU_DRAFTS_MAX_ENTRIES + 11}`, storage),
    `msg-${FEISHU_DRAFTS_MAX_ENTRIES + 11}`,
  );
});

test('handles malformed JSON and storage quota errors safely without throwing', () => {
  const broken = createMemoryStorage();
  broken.setItem(FEISHU_DRAFTS_STORAGE_KEY, '{not valid json');
  assert.equal(readFeishuDraft('local::feishu:A', broken), '');
  writeFeishuDraft('local::feishu:A', 'recovered', broken, 5000);
  assert.equal(readFeishuDraft('local::feishu:A', broken), 'recovered');

  const alwaysFails = createMemoryStorage({ throwOnSet: true });
  assert.doesNotThrow(() => writeFeishuDraft('local::feishu:A', 'test', alwaysFails, 6000));

  const quotaFallback = createMemoryStorage({ failOnce: true });
  assert.doesNotThrow(() => writeFeishuDraft('local::feishu:A', 'important', quotaFallback, 7000));
  assert.equal(readFeishuDraft('local::feishu:A', quotaFallback), 'important');
});
