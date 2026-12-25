import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppDatabase } from '../db.js';
import type { HostDriver, RawTmuxPane, TmuxWindowSizeMode } from '../drivers/types.js';
import { MonitorEngine } from '../engine/monitor.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRawPane(overrides: Partial<RawTmuxPane>): RawTmuxPane {
  return {
    sessionId: '$1',
    sessionName: 'holomotion',
    sessionAttached: true,
    windowId: '@1',
    windowIndex: 1,
    windowName: 'train',
    windowActive: true,
    windowPaneCount: 4,
    windowZoomed: false,
    paneId: '%1',
    paneIndex: 1,
    width: 105,
    height: 30,
    active: true,
    dead: false,
    currentCommand: 'bash',
    paneTitle: 'holomotion',
    currentPath: '/tmp',
    pid: 1001,
    ...overrides,
  };
}

describe('MonitorEngine zoom & resize lifecycle races', () => {
  const engines: MonitorEngine[] = [];
  const dbs: AppDatabase[] = [];

  afterEach(async () => {
    while (engines.length > 0) {
      await engines.pop()!.stop();
    }
    while (dbs.length > 0) {
      dbs.pop()!.close();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('prevents a stale in-flight poll from reverting windowZoomed=false and triggers refreshHostNow for fresh post-zoom dimensions', async () => {
    const dir = makeTempDir('am-zoom-lifecycle-');
    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 2000,
      defaultSilenceThresholdMs: 4000,
    });
    dbs.push(db);

    let zoomedPaneId: string | null = null;
    let pollCallCount = 0;
    const stalePollGate: { release: (() => void) | null } = { release: null };
    let stalePollEnteredResolve: (() => void) | null = null;
    const stalePollEntered = new Promise<void>((res) => {
      stalePollEnteredResolve = res;
    });

    const getLivePanes = (): RawTmuxPane[] => [
      makeRawPane({
        paneId: '%1',
        paneIndex: 1,
        width: zoomedPaneId === '%1' ? 213 : 105,
        height: zoomedPaneId === '%1' ? 56 : 30,
        active: zoomedPaneId ? zoomedPaneId === '%1' : true,
        windowZoomed: zoomedPaneId !== null,
      }),
      makeRawPane({
        paneId: '%2',
        paneIndex: 2,
        width: zoomedPaneId === '%2' ? 213 : 105,
        height: zoomedPaneId === '%2' ? 56 : 30,
        active: zoomedPaneId === '%2',
        windowZoomed: zoomedPaneId !== null,
      }),
    ];

    const driver: HostDriver = {
      hostId: 'local',
      isLocal: true,
      getStatus: () => ({
        connectionState: 'connected',
        latencyMs: 5,
        lastSeenAt: Date.now(),
        errorMessage: null,
      }),
      async listPanes() {
        pollCallCount += 1;
        const snapshotAtStart = getLivePanes();
        // On poll #2, pause AFTER reading pre-zoom panes so toggleZoomPane completes mid-poll!
        if (pollCallCount === 2) {
          stalePollEnteredResolve?.();
          await new Promise<void>((res) => {
            stalePollGate.release = res;
          });
        }
        return snapshotAtStart;
      },
      capturePane: async () => ({ ansi: 'ok\n', plain: 'ok\n' }),
      sendText: async () => {},
      sendKey: async () => {},
      newWindow: async () => {},
      killPane: async () => {},
      async setPaneZoom(paneId: string, zoomed: boolean) {
        if (zoomed) {
          const changed = zoomedPaneId !== paneId;
          zoomedPaneId = paneId;
          return { changed, zoomed: true };
        }
        const changed = zoomedPaneId !== null;
        zoomedPaneId = null;
        return { changed, zoomed: false };
      },
      reconnect: async () => {},
      dispose: async () => {},
    };

    const engine = new MonitorEngine({
      db,
      localDriver: driver,
      kittyDriver: null,
      standaloneMonitor: null,
      antigravityAppMonitor: null,
      feishuMonitor: null,
    });
    engines.push(engine);

    // Poll #1: hydrate initial unzoomed panes
    await engine.pollHost('local');
    expect(engine.getPane('local::%2')?.windowZoomed).toBe(false);
    expect(engine.getPane('local::%2')?.width).toBe(105);

    // Poll #2 starts BEFORE zoom (captures pre-zoom windowZoomed=false), then pauses mid-flight
    const stalePollPromise = engine.pollHost('local');
    await stalePollEntered;

    // While Poll #2 is paused mid-flight, zoom local::%2!
    const zoomRes = await engine.toggleZoomPane('local::%2', true);
    expect(zoomRes).toEqual({ changed: true, zoomed: true });

    // Cached state must IMMEDIATELY reflect zoomed=true & active=true
    expect(engine.getPane('local::%2')?.windowZoomed).toBe(true);
    expect(engine.getPane('local::%2')?.active).toBe(true);
    expect(engine.getPane('local::%1')?.active).toBe(false);

    // Now release the stale Poll #2 (which had captured pre-zoom windowZoomed=false)
    stalePollGate.release?.();
    await stalePollPromise;

    // Stale Poll #2 MUST NOT revert windowZoomed back to false!
    expect(engine.getPane('local::%2')?.windowZoomed).toBe(true);
    expect(engine.getPane('local::%2')?.active).toBe(true);

    // Wait briefly for refreshHostNow (Poll #3) to finish and deliver live 213x56 dims
    await new Promise((res) => setTimeout(res, 60));
    expect(pollCallCount).toBeGreaterThanOrEqual(3);
    expect(engine.getPane('local::%2')?.windowZoomed).toBe(true);
    expect(engine.getPane('local::%2')?.width).toBe(213);
    expect(engine.getPane('local::%2')?.height).toBe(56);

    // Unzooming externally later is still observed cleanly by subsequent polls (Poll #4+)
    zoomedPaneId = null;
    await engine.pollHost('local');
    expect(engine.getPane('local::%2')?.windowZoomed).toBe(false);
    expect(engine.getPane('local::%2')?.width).toBe(105);
  });

  it('prevents stale in-flight poll from reverting external resizePaneWindow dimensions and refreshes live state', async () => {
    const dir = makeTempDir('am-resize-lifecycle-');
    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 2000,
      defaultSilenceThresholdMs: 4000,
    });
    dbs.push(db);

    let width = 78;
    let height = 21;
    let pollCallCount = 0;
    const stalePollGate: { release: (() => void) | null } = { release: null };
    let stalePollEnteredResolve: (() => void) | null = null;
    const stalePollEntered = new Promise<void>((res) => {
      stalePollEnteredResolve = res;
    });

    const driver: HostDriver = {
      hostId: 'local',
      isLocal: true,
      getStatus: () => ({
        connectionState: 'connected',
        latencyMs: 5,
        lastSeenAt: Date.now(),
        errorMessage: null,
      }),
      async listPanes() {
        pollCallCount += 1;
        const snap = [
          makeRawPane({
            paneId: 'sock:train::%1',
            windowId: 'sock:train::@1',
            windowPaneCount: 1,
            tmuxSocket: 'train',
            width,
            height,
          }),
        ];
        if (pollCallCount === 2) {
          stalePollEnteredResolve?.();
          await new Promise<void>((res) => {
            stalePollGate.release = res;
          });
        }
        return snap;
      },
      capturePane: async () => ({ ansi: 'ok\n', plain: 'ok\n' }),
      sendText: async () => {},
      sendKey: async () => {},
      newWindow: async () => {},
      killPane: async () => {},
      async resizeWindow(_paneId: string, cols: number, rows: number, _mode?: TmuxWindowSizeMode) {
        const prevWidth = width;
        const prevHeight = height;
        width = cols;
        height = rows;
        return { width, height, prevWidth, prevHeight, prevWindowSize: 'latest' };
      },
      reconnect: async () => {},
      dispose: async () => {},
    };

    const engine = new MonitorEngine({
      db,
      localDriver: driver,
      kittyDriver: null,
      standaloneMonitor: null,
      antigravityAppMonitor: null,
      feishuMonitor: null,
    });
    engines.push(engine);

    await engine.pollHost('local');
    expect(engine.getPane('local::sock:train::%1')?.width).toBe(78);

    const stalePollPromise = engine.pollHost('local');
    await stalePollEntered;

    const resized = await engine.resizePaneWindow('local::sock:train::%1', 180, 48);
    expect(resized.width).toBe(180);
    expect(engine.getPane('local::sock:train::%1')?.width).toBe(180);

    stalePollGate.release?.();
    await stalePollPromise;

    // Stale Poll #2 must NOT revert cached width back to 78!
    expect(engine.getPane('local::sock:train::%1')?.width).toBe(180);
    expect(engine.getPane('local::sock:train::%1')?.height).toBe(48);

    // Wait for scheduled refreshHostNow (120ms) to complete
    await new Promise((res) => setTimeout(res, 200));
    expect(pollCallCount).toBeGreaterThanOrEqual(3);
    expect(engine.getPane('local::sock:train::%1')?.width).toBe(180);
  });
});
