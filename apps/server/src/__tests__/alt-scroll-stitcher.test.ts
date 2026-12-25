import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AltScrollStitcher,
  applyPaneTermDelta,
  computeAltScrollEdgePrefetch,
  computePaneTermDelta,
  createPaneTermStateFromFrame,
  detectAltScreenChromeBounds,
  getEdgePrefetchDirection,
  normalizeAltScrollLineForMatch,
  type AltScrollFrameInput,
  type PaneTerminalFrame,
} from '@agent-monitor/shared';
import { AuthService } from '../auth.js';
import { AppDatabase } from '../db.js';
import { LocalKittyDriver, type KittyCommandRunner } from '../drivers/local-kitty.js';
import { parseLocalTmuxCombinedFrameOutput } from '../drivers/local-tmux.js';
import { getSshPostInputSleepSec } from '../drivers/ssh-tmux.js';
import type { HostDriver, PaneFrameResult, RawTmuxPane } from '../drivers/types.js';
import { MonitorEngine } from '../engine/monitor.js';
import { createServer } from '../server.js';
import {
  MAX_COALESCED_WHEEL_TICKS_PER_OP,
  enqueuePaneTermInputOp,
  splitMouseWheelInputTicks,
  type PendingInputOp,
} from '../ws/pane-term.js';

const BOTTOM_DIVIDER = '─'.repeat(60);

function makeTuiFrame(opts: {
  paneKey?: string;
  width?: number;
  height?: number;
  topChrome?: string[];
  body: string[];
  bottomChrome?: string[];
  cursorX?: number;
  cursorY?: number;
  cursorVisible?: boolean;
  alternateOn?: boolean;
}): AltScrollFrameInput {
  const top = opts.topChrome ?? [];
  const bottom = opts.bottomChrome ?? [
    BOTTOM_DIVIDER,
    '> ',
    BOTTOM_DIVIDER,
    '-- INSERT --   ? for shortcuts   Gemini 4 Neon',
  ];
  const lines = [...top, ...opts.body, ...bottom];
  const width = opts.width ?? 80;
  const height = opts.height ?? lines.length;
  const defaultCursorY = bottom.length >= 2 ? top.length + opts.body.length + 1 : Math.max(0, lines.length - 1);
  return {
    paneKey: opts.paneKey ?? 'local::%1',
    width,
    height,
    lines,
    cursorX: opts.cursorX ?? 2,
    cursorY: opts.cursorY ?? defaultCursorY,
    cursorVisible: opts.cursorVisible ?? true,
    alternateOn: opts.alternateOn ?? true,
  };
}

function makeHistoryBody(total: number, start: number, count: number): string[] {
  const out: string[] = [];
  for (let i = start; i < Math.min(total, start + count); i++) {
    out.push(`Line ${String(i).padStart(3, '0')}: assistant response content item #${i}`);
  }
  return out;
}

describe('AltScrollStitcher', () => {
  it('separates fixed bottom input box, stitches scroll-up history, and scrolls back down with zero skipped lines', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400, prefetchThresholdRows: 5 });
    const TOTAL = 60;
    const BODY_H = 10;

    // Frame 0: live bottom showing lines 50..59 + 4-row fixed bottom input box
    const r0 = stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, 50, BODY_H) }));
    expect(r0.outcome).toBe('init');
    expect(r0.remoteScrolledUp).toBe(false);
    expect(r0.bodyLineCount).toBe(10);
    expect(stitcher.getSnapshot().bottomChrome).toHaveLength(4);

    // Scroll UP 4 lines per remote frame across 4 steps: 50->46->42->38->34
    for (const start of [46, 42, 38, 34]) {
      const r = stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, start, BODY_H) }));
      expect(r.outcome).toBe('scrolled_up');
      expect(r.shift).toBe(4);
      expect(r.prependedLines).toBe(4);
      expect(r.remoteScrolledUp).toBe(true);
    }

    const snap = stitcher.getSnapshot();
    expect(snap.bodyLines).toHaveLength(26); // lines 34..59
    expect(snap.bottomChrome).toHaveLength(4);
    // Bottom chrome must NEVER leak into body
    expect(snap.bodyLines.some((l) => l.raw.includes('-- INSERT --') || l.raw === '> ')).toBe(false);
    expect(snap.bodyLines[0].raw).toContain('Line 034:');
    expect(snap.bodyLines[25].raw).toContain('Line 059:');
    expect(stitcher.getLinesBelowRemoteWindow()).toBe(16);

    // Move local viewport to very top of stitched buffer (pinned chrome mode: 10 body rows + 4 bottom chrome = 14 rows)
    const upStep = stitcher.scrollByVisualRows(100, { viewportRows: 14, chromeMode: 'pinned' });
    expect(upStep.consumedRows).toBe(16);
    expect(upStep.remainingRows).toBe(84);
    expect(upStep.viewport.effectiveChromeMode).toBe('pinned');
    expect(upStep.viewport.lines).toHaveLength(14);
    expect(upStep.viewport.lines[0]).toContain('Line 034:');
    expect(upStep.viewport.lines[9]).toContain('Line 043:');
    // Input box stays pinned at rows 10..13 while reading older history
    expect(upStep.viewport.lines[11]).toBe('> ');
    expect(upStep.viewport.cursorInViewport).toBe(true);
    expect(upStep.viewport.cursorViewportRow).toBe(11);
    expect(upStep.viewport.cursorViewportCol).toBe(2);

    // Scroll back DOWN 1 row at a time — verify EVERY SINGLE line 34..59 appears with zero skips
    const seenTopLines: string[] = [upStep.viewport.lines[0]];
    for (let step = 0; step < 16; step++) {
      const down = stitcher.scrollByVisualRows(-1, { viewportRows: 14, chromeMode: 'pinned' });
      expect(down.consumedRows).toBe(-1);
      expect(down.remainingRows).toBe(0);
      seenTopLines.push(down.viewport.lines[0]);
      // Input box remains cleanly pinned at row 11, never pulled through the middle of history
      expect(down.viewport.lines[11]).toBe('> ');
    }
    expect(seenTopLines.map((l) => l.slice(0, 8))).toEqual(
      Array.from({ length: 17 }, (_, i) => `Line ${String(34 + i).padStart(3, '0')}`)
    );

    // Now simulate remote wheel-down frames syncing back to live bottom (34->38->42->46->50)
    const idsBeforeSync = stitcher.getSnapshot().bodyLines.map((b) => b.id);
    for (const start of [38, 42, 46, 50]) {
      const r = stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, start, BODY_H) }));
      expect(r.outcome).toBe('scrolled_down');
      expect(r.shift).toBe(-4);
      expect(r.appendedLines).toBe(0);
    }
    // Reused exact existing lineIds with zero duplication and remoteScrolledUp returns to false
    expect(stitcher.getSnapshot().bodyLines.map((b) => b.id)).toEqual(idsBeforeSync);
    expect(stitcher.isRemoteScrolledUp()).toBe(false);
    expect(stitcher.isAtLiveBottom()).toBe(true);
  });

  it('auto-detects topChrome + bottomChrome across ticking footer timers and right-edge scrollbars', () => {
    const stitcher = new AltScrollStitcher();
    const width = 60;
    const withScrollbar = (text: string, glyph: string) =>
      `${text}${' '.repeat(Math.max(2, width - text.length - 1))}${glyph}`;

    expect(normalizeAltScrollLineForMatch(withScrollbar('Hello world', '█'), width)).toBe('Hello world');
    expect(normalizeAltScrollLineForMatch(withScrollbar('Hello world', '░'), width)).toBe('Hello world');

    const topChrome = ['╭── Session: main ──╮', '│ Model: Neon xhigh │'];
    const makeFrame = (start: number, thumbIdx: number, seconds: number) =>
      makeTuiFrame({
        width,
        topChrome,
        body: Array.from({ length: 10 }, (_, i) =>
          withScrollbar(`Body row #${start + i} output text`, i >= thumbIdx && i < thumbIdx + 3 ? '█' : '░')
        ),
        bottomChrome: [
          '─'.repeat(width),
          '> ',
          '─'.repeat(width),
          `-- INSERT --   Working ${seconds}s   ? for shortcuts`,
        ],
      });

    stitcher.ingestFrame(makeFrame(20, 7, 12));
    const res1 = stitcher.ingestFrame(makeFrame(17, 5, 13));
    expect(res1.outcome).toBe('scrolled_up');
    expect(res1.shift).toBe(3);
    expect(res1.prependedLines).toBe(3);

    const snap = stitcher.getSnapshot();
    expect(snap.topChrome).toEqual(topChrome);
    expect(snap.bottomChrome).toHaveLength(4);
    expect(snap.bottomChrome[3]).toContain('Working 13s');
    // Top chrome stripped cleanly from body once empirical shift revealed it
    expect(snap.bodyLines).toHaveLength(13); // 17..29
    expect(snap.bodyLines.some((l) => l.raw.includes('Session: main'))).toBe(false);

    // Remote body row range targets rows 2..11 (1-indexed: 3..12), safely away from top & bottom chrome
    const range = stitcher.getRemoteBodyRowRange();
    expect(range.startRow0).toBe(2);
    expect(range.endRow0).toBe(11);
    expect(range.startRow1).toBe(3);
    expect(range.endRow1).toBe(12);
    expect(range.midRow1).toBe(7);

    // Timer-only tick with no scroll updates chrome in-place without disturbing body lineIds
    const bodyIdsBefore = snap.bodyLines.map((l) => l.id);
    const resTick = stitcher.ingestFrame(makeFrame(17, 5, 14));
    expect(resTick.outcome).toBe('updated');
    expect(resTick.shift).toBe(0);
    expect(stitcher.getSnapshot().bodyLines.map((l) => l.id)).toEqual(bodyIdsBefore);
    expect(stitcher.getSnapshot().bottomChrome[3]).toContain('Working 14s');
  });

  it('keeps viewport anchored with zero jump while live output streams or older history prepends', () => {
    const stitcher = new AltScrollStitcher();
    const BODY_H = 12;

    // Initial live bottom: lines 0..11
    stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(40, 0, BODY_H) }));
    // Stream 8 more lines so buffer has 0..19 (still at live bottom)
    for (const start of [4, 8]) {
      const r = stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(40, start, BODY_H) }));
      expect(r.outcome).toBe('scrolled_down');
      expect(r.remoteScrolledUp).toBe(false);
    }
    expect(stitcher.getBodyLineCount()).toBe(20);

    // User scrolls UP locally by 6 rows (reading lines 2..13 in a 16-row pinned viewport: 12 body + 4 bottom)
    const scrolled = stitcher.scrollByVisualRows(6, { viewportRows: 16, chromeMode: 'pinned' });
    expect(scrolled.consumedRows).toBe(6);
    expect(scrolled.viewport.lines[0]).toContain('Line 002:');
    expect(scrolled.viewport.isAtLocalBottom).toBe(false);
    expect(scrolled.viewport.hasUnseenOutput).toBe(false);

    // Live agent streams 4 more lines (20..23) while user is scrolled up reading Line 002
    const streamed = stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(40, 12, BODY_H) }));
    expect(streamed.outcome).toBe('scrolled_down');
    expect(streamed.appendedLines).toBe(4);
    expect(streamed.remoteScrolledUp).toBe(false);
    expect(streamed.hasUnseenOutput).toBe(true);

    // Viewport stays ROCK-SOLID on Line 002 (zero drift!), bottomOffsetRows grew from 6 to 10
    const afterStream = stitcher.renderViewport({ viewportRows: 16, chromeMode: 'pinned' });
    expect(afterStream.lines[0]).toContain('Line 002:');
    expect(afterStream.bottomOffsetRows).toBe(10);
    expect(afterStream.hasUnseenOutput).toBe(true);
    expect(afterStream.isAtLocalBottom).toBe(false);

    // Scroll back to bottom clears unseen output and shows latest Line 023
    stitcher.scrollToBottom();
    const atBottom = stitcher.renderViewport({ viewportRows: 16, chromeMode: 'pinned' });
    expect(atBottom.isAtLiveBottom).toBe(true);
    expect(atBottom.hasUnseenOutput).toBe(false);
    expect(atBottom.lines[11]).toContain('Line 023:');
  });

  it('supports inline mobile chrome mode, width wrapping, visualRowMap alignment, and zoom anchor stability', () => {
    const stitcher = new AltScrollStitcher();
    const longBody = Array.from({ length: 12 }, (_, i) =>
      `Row${String(i).padStart(2, '0')}: ${'abcdefghij'.repeat(8)}` // 87 cols wide
    );
    const frame = makeTuiFrame({
      width: 90,
      body: longBody,
      bottomChrome: ['─'.repeat(90), '> hello world', '─'.repeat(90), '-- INSERT --'],
      cursorX: 13,
      cursorY: 13, // '> hello world'
    });
    stitcher.ingestFrame(frame);

    // Render at narrow mobile wrapCols = 30 with inline chrome mode
    const vBottom = stitcher.renderViewport({
      viewportRows: 12,
      wrapCols: 30,
      chromeMode: 'inline',
    });
    expect(vBottom.effectiveChromeMode).toBe('inline');
    expect(vBottom.lines).toHaveLength(12);
    expect(vBottom.visualRowMap).toHaveLength(12);
    // At bottom, '> hello world' (logicalLine 13) is visible and cursor maps accurately
    expect(vBottom.cursorInViewport).toBe(true);
    expect(vBottom.lines[vBottom.cursorViewportRow]).toContain('> hello world');
    expect(vBottom.cursorViewportCol).toBe(13);
    expect(vBottom.visualRowMap[vBottom.cursorViewportRow].logicalLine).toBe(13);

    // Verify softWrapped + colOffset alignment on wrapped body rows
    const wrappedSoftRows = vBottom.visualRowMap.filter((m) => m.softWrapped === true);
    expect(wrappedSoftRows.length).toBeGreaterThan(0);
    expect(wrappedSoftRows.every((m) => m.colOffset > 0)).toBe(true);

    // Scroll UP 15 visual rows in inline mode -> bottomChrome scrolls off-screen (100% reading height)
    const vUp = stitcher.scrollByVisualRows(15, {
      viewportRows: 12,
      wrapCols: 30,
      chromeMode: 'inline',
    });
    expect(vUp.consumedRows).toBe(15);
    expect(vUp.viewport.cursorInViewport).toBe(false);
    expect(vUp.viewport.lines.some((l) => l.includes('-- INSERT --'))).toBe(false);
    const anchoredRowTag = vUp.viewport.lines[0].match(/Row\d\d/)?.[0];
    const anchoredLineId = stitcher.getSnapshot().anchor?.lineId;
    expect(anchoredLineId).toBeGreaterThan(0);

    // Change wrapCols (zoom in 30 -> 24, then zoom out 24 -> 45): viewport remains anchored on SAME logical line!
    const vZoomIn = stitcher.renderViewport({
      viewportRows: 12,
      wrapCols: 24,
      chromeMode: 'inline',
    });
    const vZoomOut = stitcher.renderViewport({
      viewportRows: 12,
      wrapCols: 45,
      chromeMode: 'inline',
    });
    if (anchoredRowTag) {
      expect(vZoomIn.lines[0]).toContain(anchoredRowTag);
      expect(vZoomOut.lines[0]).toContain(anchoredRowTag);
    }
    expect(vZoomOut.visualRowMap).toHaveLength(12);

    // Pure explicit bottomOffsetRows override works without mutating anchor
    const vPure = stitcher.renderViewport({
      viewportRows: 12,
      wrapCols: 45,
      chromeMode: 'inline',
      bottomOffsetRows: 0,
    });
    expect(vPure.isAtLocalBottom).toBe(true);
    expect(vPure.cursorInViewport).toBe(true);
    expect(stitcher.getSnapshot().anchor?.lineId).toBe(anchoredLineId);
  });

  it('enforces maxBodyLines ring buffer cap in both directions and resets cleanly on resize, pane switch, alternateOn=false, and disjoint screens', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 50 });
    const TOTAL = 120;
    const BODY_H = 12;

    // Start at bottom (lines 108..119) and scroll UP 60 lines (to 48..59) in 4-line steps
    stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, 108, BODY_H) }));
    for (let start = 104; start >= 48; start -= 4) {
      stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, start, BODY_H) }));
    }

    const snapUp = stitcher.getSnapshot();
    expect(snapUp.bodyLines).toHaveLength(50); // capped at maxBodyLines
    expect(snapUp.bodyLines[0].raw).toContain('Line 048:');
    expect(snapUp.bodyLines[49].raw).toContain('Line 097:');
    expect(snapUp.evictedNewerCount).toBe(22); // lines 98..119 evicted from tail
    expect(stitcher.isRemoteScrolledUp()).toBe(true);

    // Scroll all the way back down to 108..119: evictedNewerCount drains back to 0 and head trims at cap 50
    for (let start = 52; start <= 108; start += 4) {
      stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, start, BODY_H) }));
    }
    const snapDown = stitcher.getSnapshot();
    expect(snapDown.bodyLines).toHaveLength(50);
    expect(snapDown.bodyLines[49].raw).toContain('Line 119:');
    expect(snapDown.evictedNewerCount).toBe(0);
    expect(stitcher.isRemoteScrolledUp()).toBe(false);

    // Disjoint modal screen resets cleanly with zero ghost lines
    const modal = stitcher.ingestFrame(
      makeTuiFrame({
        body: Array.from({ length: 12 }, (_, i) => `HELP MODAL TOPIC #${i}: completely unrelated`),
      })
    );
    expect(modal.outcome).toBe('reset');
    expect(stitcher.getBodyLineCount()).toBe(12);
    expect(stitcher.getSnapshot().bodyLines[0].raw).toContain('HELP MODAL');

    // Width resize resets
    const resizedW = stitcher.ingestFrame(
      makeTuiFrame({ width: 100, body: makeHistoryBody(40, 0, BODY_H) })
    );
    expect(resizedW.outcome).toBe('reset');

    // Height resize resets
    const resizedH = stitcher.ingestFrame(
      makeTuiFrame({ width: 100, height: 20, body: makeHistoryBody(40, 0, BODY_H) })
    );
    expect(resizedH.outcome).toBe('reset');

    // Pane switch resets
    const switched = stitcher.ingestFrame(
      makeTuiFrame({ paneKey: 'local::%9', width: 100, height: 20, body: makeHistoryBody(40, 0, BODY_H) })
    );
    expect(switched.outcome).toBe('reset');

    // Leaving alternate screen resets & empties buffer
    const leftAlt = stitcher.ingestFrame(
      makeTuiFrame({
        paneKey: 'local::%9',
        width: 100,
        height: 20,
        body: makeHistoryBody(40, 0, BODY_H),
        alternateOn: false,
      })
    );
    expect(leftAlt.outcome).toBe('reset');
    expect(stitcher.getBodyLineCount()).toBe(0);
  });

  it('computes accurate edge prefetch thresholds (4..6 rows) for top and bottom edges', () => {
    const stitcher = new AltScrollStitcher({ prefetchThresholdRows: 5 });
    const TOTAL = 50;
    const BODY_H = 10;

    // Build 30 cached body lines (lines 20..49) with remote scrolled up at lines 20..29
    stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, 40, BODY_H) }));
    for (const start of [36, 32, 28, 24, 20]) {
      stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, start, BODY_H) }));
    }
    expect(stitcher.getBodyLineCount()).toBe(30);
    expect(stitcher.isRemoteScrolledUp()).toBe(true);

    // Viewport = 14 rows pinned -> 10 body rows, maxTop = 20
    // At bottomOffset = 10 (topVisualRow = 10, rowsAbove = 10, rowsBelow = 10): neither edge is near
    const mid = stitcher.renderViewport({ viewportRows: 14, chromeMode: 'pinned', bottomOffsetRows: 10 });
    expect(mid.edgePrefetch.rowsAboveViewport).toBe(10);
    expect(mid.edgePrefetch.rowsBelowViewport).toBe(10);
    expect(mid.edgePrefetch.nearTopEdge).toBe(false);
    expect(mid.edgePrefetch.nearBottomEdge).toBe(false);
    expect(getEdgePrefetchDirection(mid, 'up')).toBeNull();
    expect(getEdgePrefetchDirection(mid, 'down')).toBeNull();

    // Within 5 rows of top edge (topVisualRow = 5) -> triggers upward prefetch
    const nearTop = stitcher.renderViewport({ viewportRows: 14, chromeMode: 'pinned', bottomOffsetRows: 15 });
    expect(nearTop.edgePrefetch.rowsAboveViewport).toBe(5);
    expect(nearTop.edgePrefetch.nearTopEdge).toBe(true);
    expect(getEdgePrefetchDirection(nearTop, 'up')).toBe('up');
    expect(getEdgePrefetchDirection(nearTop, 'up', 4)).toBeNull(); // respects custom threshold=4
    expect(getEdgePrefetchDirection(nearTop, 'up', 6)).toBe('up');

    // Within 4 rows of bottom edge while remoteScrolledUp=true -> triggers downward prefetch
    const nearBottom = stitcher.renderViewport({ viewportRows: 14, chromeMode: 'pinned', bottomOffsetRows: 4 });
    expect(nearBottom.edgePrefetch.rowsBelowViewport).toBe(4);
    expect(nearBottom.edgePrefetch.nearBottomEdge).toBe(true);
    expect(getEdgePrefetchDirection(nearBottom, 'down')).toBe('down');

    // When remote is NOT scrolled up, nearBottomEdge MUST stay false (no useless wheel-down)
    const pureNotScrolled = computeAltScrollEdgePrefetch(15, 2, false, 5, 'down');
    expect(pureNotScrolled.withinBottomThreshold).toBe(true);
    expect(pureNotScrolled.nearBottomEdge).toBe(false);
    expect(pureNotScrolled.recommendedDirection).toBeNull();

    // Pure chrome bounds helper sanity check
    const bounds = detectAltScreenChromeBounds(
      [...makeHistoryBody(15, 0, 10), BOTTOM_DIVIDER, '> ', BOTTOM_DIVIDER, '-- INSERT --'],
      11,
      80
    );
    expect(bounds).toEqual({ topChromeCount: 0, bottomChromeStart: 10 });
  });

  it('reflows multi-line box-drawing tables cleanly and preserves cached body lines when bottom input box grows/shrinks while scrolled up', () => {
    const stitcher = new AltScrollStitcher();
    const tableBody = [
      'Summary table:',
      '┌────────────┬──────────────────────────┬────────────┐',
      '│ Column A   │ Description Details      │ Status     │',
      '├────────────┼──────────────────────────┼────────────┤',
      '│ worker-1   │ Smooth cached scrolling  │ Passing    │',
      '└────────────┴──────────────────────────┴────────────┘',
      'Line 006: follow up note A',
      'Line 007: follow up note B',
      'Line 008: follow up note C',
      'Line 009: follow up note D',
    ];
    stitcher.ingestFrame(makeTuiFrame({ width: 80, body: tableBody }));

    const wrapped = stitcher.renderViewport({ viewportRows: 20, wrapCols: 36, chromeMode: 'pinned' });
    expect(wrapped.lines.some((l) => l.includes('│'))).toBe(true);
    expect(wrapped.visualRowMap).toHaveLength(wrapped.lines.length);

    // Now test input box growing 1 line while scrolled up (must NOT drop cached body lines!)
    const stitcher2 = new AltScrollStitcher();
    const TOTAL = 30;
    stitcher2.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, 20, 10) }));
    stitcher2.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, 16, 10) }));
    expect(stitcher2.getBodyLineCount()).toBe(14); // 16..29

    // Bottom input box grows from 4 rows to 5 rows, covering row 9 (Line 025) while keeping 16..24 visible
    const tallerInputFrame = makeTuiFrame({
      height: 14,
      body: makeHistoryBody(TOTAL, 16, 9),
      bottomChrome: [BOTTOM_DIVIDER, '> first draft line', '  second draft line', BOTTOM_DIVIDER, '-- INSERT --'],
      cursorY: 11,
    });
    stitcher2.ingestFrame(tallerInputFrame);
    expect(stitcher2.getBodyLineCount()).toBe(14); // Line 025 preserved!

    // Input box shrinks back to 4 rows -> Line 025 re-exposes cleanly without duplication
    stitcher2.ingestFrame(makeTuiFrame({ height: 14, body: makeHistoryBody(TOTAL, 16, 10) }));
    expect(stitcher2.getBodyLineCount()).toBe(14);
    expect(stitcher2.getSnapshot().bottomChrome).toHaveLength(4);
    expect(stitcher2.getSnapshot().bodyLines.map((b) => b.raw.slice(0, 8))).toEqual(
      Array.from({ length: 14 }, (_, i) => `Line ${String(16 + i).padStart(3, '0')}`)
    );

    // Empty frame safety
    const emptyStitcher = new AltScrollStitcher();
    emptyStitcher.ingestFrame({
      paneKey: 'local::%empty',
      width: 80,
      height: 24,
      lines: [],
      cursorX: 0,
      cursorY: 0,
      alternateOn: true,
    });
    const emptyView = emptyStitcher.renderViewport({ viewportRows: 24 });
    expect(emptyView.lines).toEqual([]);
    expect(emptyView.cursorInViewport).toBe(false);
  });

  it('supports symmetric inline overscanRows for GPU sub-pixel scrolling with accurate visualRowMap and cursor bounds', () => {
    const stitcher = new AltScrollStitcher();
    const body = makeHistoryBody(40, 0, 40);
    stitcher.ingestFrame(makeTuiFrame({ height: 44, body, cursorY: 41, cursorX: 2 }));

    // At bottom in inline mode with overscanRows=4 and viewportRows=12 -> 4 + 12 + 4 = 20 rows
    const atBottom = stitcher.renderViewport({
      viewportRows: 12,
      chromeMode: 'inline',
      overscanRows: 4,
    });
    expect(atBottom.overscanRows).toBe(4);
    expect(atBottom.lines).toHaveLength(20);
    expect(atBottom.visualRowMap).toHaveLength(20);
    // Top 4 overscan rows are real lines right above topVisualRow
    expect(atBottom.lines[0]).toContain('Line 028');
    expect(atBottom.lines[3]).toContain('Line 031');
    // Visible slice starts at index 4 (Line 032) through index 15 (-- INSERT --)
    expect(atBottom.lines[4]).toContain('Line 032');
    expect(atBottom.lines[15]).toContain('-- INSERT --');
    // Bottom 4 overscan rows are blank sentinels since we're at the very bottom
    expect(atBottom.lines.slice(16)).toEqual(['', '', '', '']);
    // Cursor is on '> ' at index 13 (inside visible window [4..15])
    expect(atBottom.cursorInViewport).toBe(true);
    expect(atBottom.cursorViewportRow).toBe(13);

    // Scroll up 2 rows -> cursor moves into bottom overscan (index 15 -> still visible) then 3 more -> index 18 (outside visible [4..15]!)
    const scrolled = stitcher.scrollByVisualRows(5, {
      viewportRows: 12,
      chromeMode: 'inline',
      overscanRows: 4,
    });
    expect(scrolled.consumedRows).toBe(5);
    expect(scrolled.viewport.lines).toHaveLength(20);
    // Cursor sits inside bottom overscan buffer -> cursorInViewport MUST be false so cursor doesn't bleed
    expect(scrolled.viewport.cursorInViewport).toBe(false);
    // Bottom overscan now holds real neighboring rows below visible window!
    expect(scrolled.viewport.lines[16]).toContain('Line 039');
    expect(scrolled.viewport.lines[18]).toContain('> ');

    // Scroll all the way to top -> top 4 overscan slots become blank sentinels
    const atTop = stitcher.scrollByVisualRows(100, {
      viewportRows: 12,
      chromeMode: 'inline',
      overscanRows: 4,
    });
    expect(atTop.viewport.lines.slice(0, 4)).toEqual(['', '', '', '']);
    expect(atTop.viewport.lines[4]).toContain('Line 000');

    // Pinned mode ignores overscanRows (returns overscanRows = 0)
    const pinned = stitcher.renderViewport({
      viewportRows: 16,
      chromeMode: 'pinned',
      overscanRows: 4,
    });
    expect(pinned.overscanRows).toBe(0);
    expect(pinned.lines).toHaveLength(16);
  });

  it('never freezes top prose lines or ratchets topChrome on desktop agy scroll-down with blank lines, top diffs, or rapid bursts (Screenshot 1 regression)', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const WIDTH = 213;
    const BODY_H = 52;
    const BOTTOM = [
      '─'.repeat(WIDTH),
      '> ',
      '─'.repeat(WIDTH),
      '-- INSERT --   ? for shortcuts   Gemini 4 Neon',
    ];
    const makeAgyFrame = (body: string[]) =>
      makeTuiFrame({
        width: WIDTH,
        height: BODY_H + BOTTOM.length, // 56 rows matching desktop 213x56
        topChrome: [],
        body,
        bottomChrome: BOTTOM,
      });

    // Build realistic 120-line agy history containing prose bullets, blank lines, dividers, and code
    const history: string[] = [];
    for (let i = 0; i < 120; i++) {
      if (i === 20) history.push('#2563eb 亮色主题高亮强调色与悬浮态统一规范说明');
      else if (i === 21) history.push('• 图表与热力图同步使用相同时间粒度与配色映射');
      else if (i === 22) history.push('• 总览左侧卡片边框与阴影层级保持一致');
      else if (i === 23) history.push('• 深色/浅色模式切换时无需刷新即可平滑生效');
      else if (i === 24 || i === 27 || i === 30 || i === 33) history.push('');
      else if (i === 36 || i === 39) history.push('─'.repeat(40));
      else if (i === 85) history.push('tz = datetime.timezone(datetime.timedelta(hours=8))');
      else history.push(`agy body line ${String(i).padStart(3, '0')}: detailed analysis output segment #${i}`);
    }

    // Start at live bottom (lines 68..119)
    stitcher.ingestFrame(makeAgyFrame(history.slice(68, 68 + BODY_H)));
    expect(stitcher.getSnapshot().topChrome).toEqual([]);

    // Scroll UP into the prose region (down to start=20), including an upward shift where top 3 rows differ
    for (const start of [60, 52, 44, 36, 28, 20]) {
      const body = history.slice(start, start + BODY_H);
      if (start === 36) {
        // Simulate transient diff near top during upward shift (d > 0)
        body[8] = `${body[8]} (re-wrapped)`;
        body[9] = `${body[9]} (re-wrapped)`;
      }
      const res = stitcher.ingestFrame(makeAgyFrame(body));
      expect(res.outcome).toBe('scrolled_up');
      expect(stitcher.getSnapshot().topChrome).toEqual([]);
    }

    // Now scroll DOWN repeatedly across blank lines (24, 27, 30, 33), dividers (36, 39),
    // AND frames where top 3-4 rows differ during downward shift (d < 0) so absMStart > 0!
    const downStarts = [24, 27, 30, 33, 36, 39, 44, 52, 60, 68];
    for (const start of downStarts) {
      const body = history.slice(start, start + BODY_H);
      if (start === 24) {
        // Blank line at row 0 AND top 3 rows changed in-place during d = -4
        body[1] = '• 图表与热力图同步 (updated)';
        body[2] = '• 总览左侧卡片 (updated)';
        body[3] = '• 深色/浅色模式 (updated)';
      }
      if (start === 44) {
        // 4 top prose rows fail to match during d = -5
        body[0] = '#2563eb transient top diff 0';
        body[1] = '• 图表与热力图同步 transient top diff 1';
        body[2] = '• 总览左侧 transient top diff 2';
        body[3] = '• 总览右侧 transient top diff 3';
      }
      const res = stitcher.ingestFrame(makeAgyFrame(body));
      expect(res.outcome).toBe('scrolled_down');
      expect(stitcher.getSnapshot().topChrome).toEqual([]);
      expect(stitcher.getSnapshot().bottomChrome).toHaveLength(4);
    }

    // Rapid wheel-down bursts at/near live bottom (identical frames + footer spinner ticks)
    for (let tick = 0; tick < 5; tick++) {
      const body = history.slice(68, 68 + BODY_H);
      const res = stitcher.ingestFrame(
        makeTuiFrame({
          width: WIDTH,
          height: BODY_H + BOTTOM.length,
          topChrome: [],
          body,
          bottomChrome: [
            '─'.repeat(WIDTH),
            '> ',
            '─'.repeat(WIDTH),
            `-- INSERT --   tick ${tick}   ? for shortcuts`,
          ],
        })
      );
      expect(res.shift).toBe(0);
      expect(stitcher.getSnapshot().topChrome).toEqual([]);
    }

    // Render desktop 213->171 cols pinned viewport at live bottom:
    // ZERO frozen top prose lines (`#2563eb`, `• 图表与热力图同步`) above `timedelta(hours=8)`!
    const vp = stitcher.renderViewport({
      viewportRows: 56,
      wrapCols: 171,
      chromeMode: 'pinned',
    });
    expect(vp.effectiveChromeMode).toBe('pinned');
    expect(vp.topChromeRows).toBe(0);
    expect(vp.bottomChromeRows).toBe(4);
    expect(vp.lines[0]).toContain('agy body line 068:');
    expect(vp.lines.some((l) => l.includes('timedelta(hours=8)'))).toBe(true);
    expect(vp.lines.some((l) => l.includes('#2563eb'))).toBe(false);
    expect(vp.lines.some((l) => l.includes('图表与热力图同步'))).toBe(false);
  });

  it('never pins or duplicates collapsed/expanded action summary lines at top during downward shift (Screenshot 2 regression)', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const WIDTH = 213;
    const BODY_H = 24;
    const BOTTOM = [
      '─'.repeat(WIDTH),
      '> ',
      '─'.repeat(WIDTH),
      '-- INSERT --   ? for shortcuts',
    ];
    const makeFrame = (body: string[]) =>
      makeTuiFrame({
        width: WIDTH,
        height: BODY_H + BOTTOM.length,
        topChrome: [],
        body,
        bottomChrome: BOTTOM,
      });

    const history: string[] = [
      'Prompt: inspect TopBar and scroll behavior',
      '… 6 more actions',
      '● Explored 1 file',
      '● Used 8 tools',
      ...Array.from({ length: 40 }, (_, i) => `Detail line ${String(i).padStart(2, '0')}: implementation analysis`),
    ];

    // Frame 0: start scrolled up at index 10..33, then scroll UP to index 0..23
    stitcher.ingestFrame(makeFrame(history.slice(10, 10 + BODY_H)));
    stitcher.ingestFrame(makeFrame(history.slice(5, 5 + BODY_H)));
    stitcher.ingestFrame(makeFrame(history.slice(0, BODY_H)));
    expect(stitcher.getSnapshot().topChrome).toEqual([]);

    // Frame 3: scroll DOWN by 1 (d = -1), AND top 3 action lines re-render with expanded details
    // so absMStart = 3 > 0 while d = -1 < 0 (exact Screenshot 2 trigger!).
    const downBody = history.slice(1, 1 + BODY_H);
    downBody[0] = '… 6 more actions (expanded)';
    downBody[1] = '● Explored 1 file (TopBar.tsx)';
    downBody[2] = '● Used 8 tools (read_file, edit_file, run_command)';
    const resDown = stitcher.ingestFrame(makeFrame(downBody));
    expect(resDown.outcome).toBe('scrolled_down');
    expect(resDown.shift).toBe(-1);

    const snap = stitcher.getSnapshot();
    expect(snap.topChrome).toEqual([]);
    expect(snap.remoteWindowStart).toBe(1);

    // Every action line appears ONCE in bodyLines — ZERO duplication!
    expect(snap.bodyLines.filter((l) => l.raw.includes('Explored 1 file'))).toHaveLength(1);
    expect(snap.bodyLines.filter((l) => l.raw.includes('Used 8 tools'))).toHaveLength(1);
    expect(snap.bodyLines[1].raw).toBe('… 6 more actions (expanded)');
    expect(snap.bodyLines[2].raw).toBe('● Explored 1 file (TopBar.tsx)');
    expect(snap.bodyLines[3].raw).toBe('● Used 8 tools (read_file, edit_file, run_command)');

    // Even if row 0 coincidentally repeats (`● Used 8 tools`) while rows 1..2 differ during d < 0,
    // topChrome STILL stays empty (dirty top-edge protection)!
    const downBody2 = history.slice(4, 4 + BODY_H);
    downBody2[0] = '… 6 more actions (expanded)'; // matches prev[0]!
    downBody2[1] = 'transient diff A';
    downBody2[2] = 'transient diff B';
    const resDown2 = stitcher.ingestFrame(makeFrame(downBody2));
    expect(resDown2.outcome).toBe('scrolled_down');
    expect(stitcher.getSnapshot().topChrome).toEqual([]);

    // Scroll to the very top locally in desktop pinned mode: ZERO frozen topChrome, ZERO duplicates!
    const topStep = stitcher.scrollByVisualRows(200, {
      viewportRows: BODY_H + BOTTOM.length,
      wrapCols: 171,
      chromeMode: 'pinned',
    });
    expect(topStep.viewport.topChromeRows).toBe(0);
    expect(topStep.viewport.lines.filter((l) => l.includes('Explored 1 file'))).toHaveLength(1);
    expect(topStep.viewport.lines.filter((l) => l.includes('Used 8 tools'))).toHaveLength(1);
  });

  it('preserves genuine stationary fixed top status bar (htop header) and automatically un-pins it when it starts scrolling or changing', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const header = '  PID USER      PRI  NI  VIRT   RES  CPU% MEM%   Command';
    const procs = Array.from(
      { length: 40 },
      (_, i) => `${String(1000 + i).padStart(5)} yy         20   0  120M   24M   1.2  0.4   worker-${i}`
    );
    const makeHtopFrame = (lines: string[]): AltScrollFrameInput => ({
      paneKey: 'local::%htop',
      width: 90,
      height: lines.length,
      lines,
      cursorX: 0,
      cursorY: lines.length - 1,
      cursorVisible: false,
      alternateOn: true,
    });

    // Frame 0: initial view with fixed top header + procs[20..33]
    stitcher.ingestFrame(makeHtopFrame([header, ...procs.slice(20, 34)]));
    // Frame 1: scroll UP by 4 with header strictly stationary -> detects 1-row topChrome
    const r1 = stitcher.ingestFrame(makeHtopFrame([header, ...procs.slice(16, 30)]));
    expect(r1.outcome).toBe('scrolled_up');
    expect(r1.shift).toBe(4);
    expect(stitcher.getSnapshot().topChrome).toEqual([header]);
    expect(stitcher.getSnapshot().bodyLines.some((l) => l.raw === header)).toBe(false);

    const vpPinned = stitcher.renderViewport({ viewportRows: 15, chromeMode: 'pinned' });
    expect(vpPinned.topChromeRows).toBe(1);
    expect(vpPinned.lines[0]).toBe(header);

    // Frame 2: scroll DOWN by 3 with header STILL stationary -> topChrome remains pinned cleanly
    const r2 = stitcher.ingestFrame(makeHtopFrame([header, ...procs.slice(19, 33)]));
    expect(r2.outcome).toBe('scrolled_down');
    expect(r2.shift).toBe(-3);
    expect(stitcher.getSnapshot().topChrome).toEqual([header]);

    // Frame 3: header disappears and top row starts scrolling WITH body (d = -2, procs[20..34])!
    // Must immediately un-pin topChrome back to [] and align remoteWindowStart with zero duplication.
    const r3 = stitcher.ingestFrame(makeHtopFrame(procs.slice(20, 35)));
    expect(r3.outcome).toBe('scrolled_down');
    expect(stitcher.getSnapshot().topChrome).toEqual([]);
    const vpAfterScrollUnpin = stitcher.renderViewport({ viewportRows: 15, chromeMode: 'pinned' });
    expect(vpAfterScrollUnpin.topChromeRows).toBe(0);
    expect(vpAfterScrollUnpin.lines[0]).toBe(procs[20]);
    expect(stitcher.getSnapshot().bodyLines.filter((l) => l.raw === procs[20])).toHaveLength(1);

    // Also test in-place change (d === 0) un-pinning an active stationary top bar cleanly!
    const stitcher2 = new AltScrollStitcher({ maxBodyLines: 400 });
    stitcher2.ingestFrame(makeHtopFrame([header, ...procs.slice(20, 34)]));
    stitcher2.ingestFrame(makeHtopFrame([header, ...procs.slice(16, 30)]));
    expect(stitcher2.getSnapshot().topChrome).toEqual([header]);

    // Row 0 changes in-place to procs[15] (body rows 1..14 unchanged -> d === 0)
    const rInPlace = stitcher2.ingestFrame(makeHtopFrame([procs[15], ...procs.slice(16, 30)]));
    expect(rInPlace.outcome).toBe('updated');
    expect(stitcher2.getSnapshot().topChrome).toEqual([]);
    expect(stitcher2.getSnapshot().bodyLines[0].raw).toBe(procs[15]);
    expect(stitcher2.getSnapshot().bodyLines[1].raw).toBe(procs[16]);
    expect(stitcher2.renderViewport({ viewportRows: 15, chromeMode: 'pinned' }).topChromeRows).toBe(0);
  });

  it('never promotes changing or blank bottom body rows into bottomChrome during shifts', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const TOTAL = 50;
    const BODY_H = 12;

    // Frame 0: live bottom lines 38..49 + 4-row bottomChrome
    stitcher.ingestFrame(makeTuiFrame({ body: makeHistoryBody(TOTAL, 38, BODY_H) }));
    expect(stitcher.getSnapshot().bottomChrome).toHaveLength(4);

    // Frame 1: scroll UP by 4 (lines 34..45), but bottom 2 body rows have a transient spinner/blank diff
    const upBody = makeHistoryBody(TOTAL, 34, BODY_H);
    upBody[BODY_H - 2] = '⠋ Working on streaming chunk...';
    upBody[BODY_H - 1] = '';
    const rUp = stitcher.ingestFrame(makeTuiFrame({ body: upBody }));
    expect(rUp.outcome).toBe('scrolled_up');
    expect(rUp.shift).toBe(4);
    expect(stitcher.getSnapshot().topChrome).toEqual([]);
    // Bottom chrome MUST remain strictly 4 rows — never swallowing the bottom 2 body rows!
    expect(stitcher.getSnapshot().bottomChrome).toHaveLength(4);

    // Frame 2: scroll DOWN by 4 (lines 38..49), with bottom matched rows differing before new lines
    const downBody = makeHistoryBody(TOTAL, 38, BODY_H);
    downBody[BODY_H - 5] = 'transient bottom diff near fold';
    const rDown = stitcher.ingestFrame(makeTuiFrame({ body: downBody }));
    expect(rDown.outcome).toBe('scrolled_down');
    expect(stitcher.getSnapshot().topChrome).toEqual([]);
    expect(stitcher.getSnapshot().bottomChrome).toHaveLength(4);
  });
});

describe('pane-term-delta signed screenShift (-12..+12)', () => {
  const makeFrame = (screenLines: string[], height = screenLines.length): PaneTerminalFrame => ({
    paneKey: 'local::%1',
    width: 120,
    height,
    cursorX: 2,
    cursorY: Math.max(0, height - 2),
    cursorVisible: true,
    alternateOn: true,
    mouseEnabled: true,
    mouseSgr: true,
    historyAnsi: '',
    screenAnsi: screenLines.length ? `${screenLines.join('\n')}\n` : '',
    capturedAt: 1000,
  });

  it('encodes and round-trips negative screenShift (-1..-12) on scroll-up with minimal patches', () => {
    const fullHistory = Array.from(
      { length: 80 },
      (_, i) => `\x1b[36mLine ${String(i).padStart(3, '0')}:\x1b[0m Detailed terminal scrollback content for row ${i}`
    );
    const chrome = [BOTTOM_DIVIDER, '> ', BOTTOM_DIVIDER, '-- INSERT --'];

    for (const shiftUp of [1, 4, 8, 12]) {
      const prevLines = [...fullHistory.slice(40, 76), ...chrome]; // 40 rows total
      const nextLines = [...fullHistory.slice(40 - shiftUp, 76 - shiftUp), ...chrome];

      const s1 = createPaneTermStateFromFrame(makeFrame(prevLines));
      const s2 = createPaneTermStateFromFrame(makeFrame(nextLines));
      const delta = computePaneTermDelta(s1, s2, 2, 1, 2000)!;

      expect(delta).not.toBeNull();
      expect(delta.screenShift).toBe(-shiftUp);
      // Only `shiftUp` newly revealed top rows + 4 fixed bottom chrome rows need patching (vs 36+ without negative shift!)
      expect(delta.screenPatches?.length).toBeLessThanOrEqual(shiftUp + chrome.length);

      const applied = applyPaneTermDelta(s1, 1, delta);
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        expect(applied.state.screenLines).toEqual(nextLines);
      }
    }
  });

  it('encodes and round-trips positive screenShift (+1..+12) and height changes cleanly', () => {
    const fullHistory = Array.from(
      { length: 80 },
      (_, i) => `\x1b[32mRow ${String(i).padStart(3, '0')}:\x1b[0m Output text payload number ${i}`
    );

    for (const shiftDown of [1, 5, 12]) {
      const prevLines = fullHistory.slice(10, 46);
      const nextLines = fullHistory.slice(10 + shiftDown, 46 + shiftDown);

      const s1 = createPaneTermStateFromFrame(makeFrame(prevLines));
      const s2 = createPaneTermStateFromFrame(makeFrame(nextLines));
      const delta = computePaneTermDelta(s1, s2, 3, 2, 3000)!;

      expect(delta.screenShift).toBe(shiftDown);
      expect(delta.screenPatches).toHaveLength(shiftDown);

      const applied = applyPaneTermDelta(s1, 2, delta);
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        expect(applied.state.screenLines).toEqual(nextLines);
      }
    }

    // Height shrink + negative shift + blank lines at top
    const prev = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
    const next = ['', '', 'A', 'B', 'C', 'D', 'E', 'F'];
    const s1 = createPaneTermStateFromFrame(makeFrame(prev));
    const s2 = createPaneTermStateFromFrame(makeFrame(next));
    const delta = computePaneTermDelta(s1, s2, 2, 1, 4000)!;
    const applied = applyPaneTermDelta(s1, 1, delta);
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(applied.state.screenLines).toEqual(next);
    }
  });
});

describe('Backend P2 scroll latency & driver optimizations', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('caps coalesced wheel ops cleanly while preserving normal keystroke coalescing', () => {
    const up = '\x1b[<64;20;10M';
    const down = '\x1b[<65;20;10M';
    expect(splitMouseWheelInputTicks(up.repeat(4))).toEqual([up, up, up, up]);
    expect(splitMouseWheelInputTicks('hello')).toBeNull();
    expect(splitMouseWheelInputTicks(`${up}a`)).toBeNull();

    // 7 wheel ticks split into <= 3-tick ops: [3, 3, 1]
    const ops: PendingInputOp[] = [];
    enqueuePaneTermInputOp(ops, up.repeat(2));
    enqueuePaneTermInputOp(ops, up.repeat(2));
    enqueuePaneTermInputOp(ops, down.repeat(3));
    expect(ops.map((o) => o.wheelTicks)).toEqual([
      MAX_COALESCED_WHEEL_TICKS_PER_OP,
      MAX_COALESCED_WHEEL_TICKS_PER_OP,
      1,
    ]);
    expect(ops.every((o) => o.isWheel === true)).toBe(true);

    // Regular keystrokes after wheel do not merge into wheel op, and coalesce with each other
    enqueuePaneTermInputOp(ops, '\r');
    enqueuePaneTermInputOp(ops, 'y\r');
    enqueuePaneTermInputOp(ops, 'y\r');
    expect(ops[ops.length - 1]).toEqual({ kind: 'input', data: '\ry\ry\r' });
  });

  it('runs adaptive fast-poll burst on /ws/pane-term and cancels early once frameHash changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-fastpoll-test-'));
    tempDirs.push(dir);

    const db = new AppDatabase({
      dataDir: dir,
      defaultPollIntervalMs: 60_000,
      defaultSilenceThresholdMs: 4500,
    });
    const auth = new AuthService({ dataDir: dir, envPassword: 'pw' });

    let screen = 'Row 0 initial\nRow 1 initial\n';
    let captureCallsAfterWheel = 0;
    let wheelDispatched = false;

    const makeFrameResult = (): PaneFrameResult => ({
      width: 80,
      height: 20,
      cursorX: 2,
      cursorY: 1,
      cursorVisible: true,
      alternateOn: true,
      mouseEnabled: true,
      mouseSgr: true,
      historyAnsi: '',
      screenAnsi: screen,
    });

    const panes: RawTmuxPane[] = [
      {
        sessionId: '$1',
        sessionName: 'demo',
        sessionAttached: true,
        windowId: '@1',
        windowIndex: 1,
        windowName: 'main',
        windowActive: true,
        paneId: '%1',
        paneIndex: 0,
        width: 80,
        height: 20,
        active: true,
        dead: false,
        currentCommand: 'agy',
        paneTitle: 'agy',
        currentPath: '/tmp',
        pid: 999999,
      },
    ];

    const driver: HostDriver = {
      hostId: 'local',
      isLocal: true,
      getStatus: () => ({
        connectionState: 'connected',
        latencyMs: 1,
        lastSeenAt: Date.now(),
        errorMessage: null,
      }),
      listPanes: async () => panes,
      capturePane: async () => ({ ansi: screen, plain: screen }),
      capturePaneFrame: async () => {
        if (wheelDispatched) captureCallsAfterWheel += 1;
        return makeFrameResult();
      },
      sendRawInput: async () => {},
      sendRawInputAndCapture: async () => {
        wheelDispatched = true;
        // Simulate Ink/React TUI finishing its repaint 25ms AFTER the immediate 18ms capture
        setTimeout(() => {
          screen = 'Row 0 SCROLLED UP!\nRow 1 initial\n';
        }, 20);
        // Immediate capture still sees OLD screen (identical frameHash)
        return makeFrameResult();
      },
      sendText: async () => {},
      sendKey: async () => {},
      newWindow: async () => {},
      killPane: async () => {},
      reconnect: async () => {},
      dispose: async () => {},
    };

    const monitor = new MonitorEngine({ db, dataDir: dir, localDriver: driver, feishuMonitor: null });
    await monitor.pollHost('local');

    const { app, cleanupWs } = await createServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'pw',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 60_000,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'no-dist'),
      },
      auth,
      monitor,
    });

    try {
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'pw' },
      });
      const cookiePair = String(login.headers['set-cookie']).split(';')[0];

      const received: Array<{ ts: number; msg: Record<string, unknown> }> = [];
      let waiter: ((m: { ts: number; msg: Record<string, unknown> }) => void) | null = null;
      const nextMsg = (): Promise<{ ts: number; msg: Record<string, unknown> }> => {
        if (received.length > 0) return Promise.resolve(received.shift()!);
        return new Promise((resolve, reject) => {
          const t = setTimeout(() => reject(new Error('WS timeout')), 2000);
          waiter = (item) => {
            clearTimeout(t);
            resolve(item);
          };
        });
      };

      const termWs = await app.injectWS(
        '/ws/pane-term?paneKey=local::%251',
        { headers: { cookie: cookiePair } },
        {
          onInit: (socket) => {
            socket.on('message', (data) => {
              const item = { ts: Date.now(), msg: JSON.parse(data.toString('utf8')) as Record<string, unknown> };
              if (waiter) {
                const fn = waiter;
                waiter = null;
                fn(item);
              } else {
                received.push(item);
              }
            });
          },
        }
      );

      const initFrame = await nextMsg();
      expect(initFrame.msg.type).toBe('frame');

      const sentAt = Date.now();
      termWs.send(JSON.stringify({ type: 'input', data: '\x1b[<64;10;5M' }));
      const updated = await nextMsg();
      const elapsedMs = updated.ts - sentAt;

      expect(updated.msg.type).toBe('frame');
      expect((updated.msg.frame as PaneTerminalFrame).screenAnsi).toContain('SCROLLED UP!');
      // Adaptive 35ms fast-poll catches the repaint well ahead of the 180ms steady poll
      expect(elapsedMs).toBeLessThan(140);

      // Early cancellation: after the 35ms poll caught the change, the 85ms & 160ms retries are cancelled
      const callsRightAfterChange = captureCallsAfterWheel;
      await new Promise((r) => setTimeout(r, 110));
      expect(captureCallsAfterWheel).toBe(callsRightAfterChange);

      termWs.terminate();
    } finally {
      await cleanupWs();
      await monitor.stop();
      await app.close();
      db.close();
    }
  });

  it('parses single-invocation LocalTmuxDriver combined output and selects 40ms SSH sleep for SGR wheel', () => {
    const sep = '<<<AM_FRAME_deadbeef>>>';
    const raw = `120\t40\t2\t38\t1\t1\t0\t0\t0\t1\t1\t${sep}\nline-0\nline-1\n`;
    const parsed = parseLocalTmuxCombinedFrameOutput(raw, sep);
    expect(parsed).toEqual({
      width: 120,
      height: 40,
      cursorX: 2,
      cursorY: 38,
      cursorVisible: true,
      alternateOn: true,
      historySize: 0,
      mouseEnabled: true,
      mouseSgr: true,
      screenAnsi: 'line-0\nline-1\n',
    });

    expect(() => parseLocalTmuxCombinedFrameOutput('malformed output\n', sep)).toThrow(
      /Failed to parse combined local tmux pane frame/
    );

    expect(getSshPostInputSleepSec('\x1b[<64;10;12M')).toBe('0.04');
    expect(getSshPostInputSleepSec('\x1b[<65;10;12M\x1b[<65;10;12M')).toBe('0.04');
    expect(getSshPostInputSleepSec('\x1b[M`!!')).toBe('0.04');
    expect(getSshPostInputSleepSec('hello\r')).toBe('0.02');
    expect(getSshPostInputSleepSec('\x1b[A')).toBe('0.02');
  });

  it('skips --extent=all on Kitty alt-screen windows and infers mouseEnabled/mouseSgr for alt-screen agent TUIs', async () => {
    const sock = '/run/user/1000/kitty-99999';
    const execCalls: string[][] = [];
    const lsJson = JSON.stringify([
      {
        id: 1,
        tabs: [
          {
            id: 1,
            title: 'agents',
            is_active: true,
            windows: [
              {
                id: 1,
                pid: 1001,
                title: 'agy',
                cwd: '/tmp/proj',
                cmdline: ['/usr/bin/zsh'],
                columns: 120,
                lines: 36,
                in_alternate_screen: true,
                foreground_processes: [{ pid: 1002, cmdline: ['node', '/usr/local/bin/agy'], cwd: '/tmp/proj' }],
              },
              {
                id: 2,
                pid: 1010,
                title: 'zsh',
                cwd: '/tmp/proj',
                cmdline: ['/usr/bin/zsh'],
                columns: 120,
                lines: 36,
                in_alternate_screen: false,
                foreground_processes: [],
              },
            ],
          },
        ],
      },
    ]);

    const runner: Partial<KittyCommandRunner> = {
      async listDir() {
        return ['kitty-99999'];
      },
      async statIsSocket() {
        return true;
      },
      readProcChildren() {
        return [];
      },
      async execKitty(args: string[]) {
        execCalls.push(args);
        if (args.includes('ls')) return lsJson;
        if (args.includes('--extent=screen')) return '╭──────╮\n│ agy  │\n╰──────╯\n> \n';
        if (args.includes('--extent=all')) return 'old-1\nold-2\n╭──────╮\n│ agy  │\n╰──────╯\n> \n';
        return '';
      },
      async runKittyWithStdin() {},
    };

    const driver = new LocalKittyDriver({ runtimeDir: '/run/user/1000', kittyListenOn: '', runner });
    await driver.listWindows();

    // 1. Alt-screen agent TUI: skips --extent=all AND enables SGR mouse tracking
    execCalls.length = 0;
    const agyFrame = await driver.captureWindowFrame('kitty:99999:1', 400);
    expect(agyFrame.alternateOn).toBe(true);
    expect(agyFrame.mouseEnabled).toBe(true);
    expect(agyFrame.mouseSgr).toBe(true);
    expect(agyFrame.historyAnsi).toBe('');
    expect(execCalls.some((args) => args.includes('--extent=all'))).toBe(false);
    expect(execCalls.some((args) => args.includes('--extent=screen'))).toBe(true);

    // 2. Normal non-alt shell: still fetches --extent=all and keeps mouseEnabled=false
    execCalls.length = 0;
    const zshFrame = await driver.captureWindowFrame('kitty:99999:2', 400);
    expect(zshFrame.alternateOn).toBe(false);
    expect(zshFrame.mouseEnabled).toBe(false);
    expect(zshFrame.mouseSgr).toBe(false);
    expect(zshFrame.historyAnsi).toBe('old-1\nold-2');
    expect(execCalls.some((args) => args.includes('--extent=all'))).toBe(true);
  });
});
