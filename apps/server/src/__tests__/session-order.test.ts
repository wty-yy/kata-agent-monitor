import { describe, expect, it } from 'vitest';
import {
  renameSessionInOrder,
  reorderSessionNames,
  sortSessionsByOrder,
  wouldSessionReorderChange,
} from '@agent-monitor/shared';

describe('session-order helpers', () => {
  const sampleSessions = [
    { sessionName: 'demo' },
    { sessionName: 'feishu-agent' },
    { sessionName: 'g1' },
    { sessionName: 'go2' },
    { sessionName: 'host' },
  ];

  it('sorts sessions by saved order and appends newly discovered sessions', () => {
    const sorted = sortSessionsByOrder(sampleSessions, ['host', 'feishu-agent', 'missing']);
    expect(sorted.map((s) => s.sessionName)).toEqual([
      'host',
      'feishu-agent',
      'demo',
      'g1',
      'go2',
    ]);
  });

  it('preserves original order when saved order is empty or undefined', () => {
    expect(sortSessionsByOrder(sampleSessions, undefined).map((s) => s.sessionName)).toEqual([
      'demo',
      'feishu-agent',
      'g1',
      'go2',
      'host',
    ]);
    expect(sortSessionsByOrder(sampleSessions, []).map((s) => s.sessionName)).toEqual([
      'demo',
      'feishu-agent',
      'g1',
      'go2',
      'host',
    ]);
  });

  it('reorders a session before or after a target session', () => {
    const names = ['demo', 'feishu-agent', 'g1', 'go2', 'host'];
    expect(reorderSessionNames(names, 'host', 'demo', 'before')).toEqual([
      'host',
      'demo',
      'feishu-agent',
      'g1',
      'go2',
    ]);
    expect(reorderSessionNames(names, 'demo', 'g1', 'after')).toEqual([
      'feishu-agent',
      'g1',
      'demo',
      'go2',
      'host',
    ]);
    expect(reorderSessionNames(names, 'feishu-agent', 'host', 'after')).toEqual([
      'demo',
      'g1',
      'go2',
      'host',
      'feishu-agent',
    ]);
  });

  it('detects no-op adjacent drop positions accurately', () => {
    const names = ['demo', 'feishu-agent', 'g1', 'go2', 'host'];
    expect(wouldSessionReorderChange(names, 'demo', 'demo', 'before')).toBe(false);
    expect(wouldSessionReorderChange(names, 'demo', 'feishu-agent', 'before')).toBe(false);
    expect(wouldSessionReorderChange(names, 'demo', 'feishu-agent', 'after')).toBe(true);
    expect(wouldSessionReorderChange(names, 'host', 'go2', 'after')).toBe(false);
    expect(wouldSessionReorderChange(names, 'host', 'go2', 'before')).toBe(true);
  });

  it('preserves slot position when renaming a session', () => {
    expect(renameSessionInOrder(['host', 'demo', 'g1'], 'demo', 'workspace')).toEqual([
      'host',
      'workspace',
      'g1',
    ]);
    expect(renameSessionInOrder(['host', 'demo', 'g1'], 'unknown', 'workspace')).toEqual([
      'host',
      'demo',
      'g1',
    ]);
    expect(renameSessionInOrder(undefined, 'demo', 'workspace')).toBeUndefined();
  });
});
