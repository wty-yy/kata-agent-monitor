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
  detectAltScreenOverlayRegions,
  getEdgePrefetchDirection,
  normalizeAltScrollLineForMatch,
  resolveVisualCellToLogical,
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
  MAX_FAST_SCROLL_WHEEL_TICKS_PER_OP,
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

  it('excludes ephemeral ↓ N lines scroll-depth overlay & classifies composer ▸ 📎 attachment bar as bottomChrome across rapid alternating UP/DOWN scroll (Bug 1 regression)', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const WIDTH = 213;
    const HEIGHT = 56;
    const FULL_DIVIDER = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const ATTACHMENT_BAR =
      '\x1b[37m▸ 📎 1 media attached (clipboard, 645 KB, image/png) (ctrl+o to expand)\x1b[39m';
    const COMPOSER_BOTTOM = [
      ATTACHMENT_BAR,
      FULL_DIVIDER,
      '\x1b[94m>\x1b[39m',
      FULL_DIVIDER,
      '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m   \x1b[2mGemini Neon · xhigh\x1b[0m',
    ]; // 5 rows total (rows 51..55)
    const LIVE_BODY_H = HEIGHT - COMPOSER_BOTTOM.length; // 51 rows (0..50)
    const SCROLLED_BODY_H = LIVE_BODY_H - 3; // 48 rows (2..49) when 2-row sticky + 1-row ↓ badge active

    const TOTAL = 180;
    const history: string[] = [];
    for (let i = 0; i < TOTAL; i++) {
      if (i === 10) {
        history.push('\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m');
      } else if (i === 70) {
        history.push(`\x1b[90m${'─'.repeat(60)}\x1b[39m`);
      } else if (i === 71) {
        history.push('\x1b[1m\x1b[34m> Turn 2: 然后这个报错解决下\x1b[0m');
      } else if (i === 130) {
        history.push(`\x1b[90m${'─'.repeat(60)}\x1b[39m`);
      } else if (i === 131) {
        history.push('\x1b[1m\x1b[34m> Turn 3: 帮我验证修复效果\x1b[0m');
      } else {
        history.push(`  Transcript row ${String(i).padStart(3, '0')}: detailed agy output payload #${i}`);
      }
    }

    const formatBadge = (linesBelow: number, turnsBelow: number) => {
      const turnText = turnsBelow === 1 ? '1 turn' : `${turnsBelow} turns`;
      const pad = ' '.repeat(Math.max(4, WIDTH - 24));
      return `${pad}\x1b[94m↓\x1b[90m ${linesBelow} lines · ${turnText}\x1b[39m`;
    };

    const makeLiveBottomFrame = (): AltScrollFrameInput => ({
      paneKey: 'local::%agy-bug1',
      width: WIDTH,
      height: HEIGHT,
      lines: [...history.slice(TOTAL - LIVE_BODY_H, TOTAL), ...COMPOSER_BOTTOM],
      cursorX: 2,
      cursorY: 53,
      cursorVisible: true,
      alternateOn: true,
    });

    const makeScrolledFrame = (
      bodyStartIdx: number,
      stickyPrompt: string,
      linesBelow: number,
      turnsBelow: number
    ): AltScrollFrameInput => ({
      paneKey: 'local::%agy-bug1',
      width: WIDTH,
      height: HEIGHT,
      lines: [
        stickyPrompt,
        FULL_DIVIDER,
        ...history.slice(bodyStartIdx, bodyStartIdx + SCROLLED_BODY_H),
        formatBadge(linesBelow, turnsBelow),
        ...COMPOSER_BOTTOM,
      ],
      cursorX: 2,
      cursorY: 53,
      cursorVisible: true,
      alternateOn: true,
    });

    // Direct overlay detector verification
    const sampleScrolled = makeScrolledFrame(21, '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m', 111, 3);
    const regions = detectAltScreenOverlayRegions(sampleScrolled.lines, sampleScrolled.cursorY, WIDTH);
    expect(regions.stickyTopCount).toBe(2);
    expect(regions.bodyStart).toBe(2);
    expect(regions.bodyEndExclusive).toBe(50);
    expect(regions.ephemeralBottomCount).toBe(1);
    expect(regions.ephemeralBottomScrollDir).toBe('down');
    expect(regions.ephemeralBottomScrollCount).toBe(111);
    expect(regions.bottomChromeStart).toBe(51); // includes ▸ 📎 1 media attached!

    // Also verify upward scroll badge & expanded attachment list detection
    const expandedAttachLines = [
      ...makeHistoryBody(30, 0, 12),
      '      ↑ 12 lines · 1 turn',
      '▾ 📎 1 media attached (clipboard, 645 KB, image/png) (ctrl+o to collapse)',
      '  1. clipboard (645 KB, image/png)',
      '─'.repeat(80),
      '> ',
      '─'.repeat(80),
      '-- INSERT --   ? for shortcuts',
    ];
    const expandedRegions = detectAltScreenOverlayRegions(expandedAttachLines, 16, 80);
    expect(expandedRegions.ephemeralBottomCount).toBe(1);
    expect(expandedRegions.ephemeralBottomScrollDir).toBe('up');
    expect(expandedRegions.bottomChromeStart).toBe(13);
    expect(expandedRegions.bodyEndExclusive).toBe(12);

    // Frame 0: Live bottom
    const r0 = stitcher.ingestFrame(makeLiveBottomFrame());
    expect(r0.outcome).toBe('init');
    expect(r0.remoteScrolledUp).toBe(false);
    expect(stitcher.getSnapshot().bottomChrome).toHaveLength(5);
    expect(stitcher.getSnapshot().bottomChrome[0]).toContain('1 media attached');

    // Rapid alternating UP/DOWN scroll reproducing the exact user screenshot sequence:
    // ↓ 66 -> ↓ 72 -> ↓ 78 -> ↓ 84 -> ↓ 90 -> ↓ 96 -> ↓ 105 -> ↓ 111 -> back down to live bottom
    const scrollSequence: Array<{ start: number; linesBelow: number; turns: number; sticky: string }> = [
      { start: 126, linesBelow: 6, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 2: 然后这个报错解决下\x1b[0m' },
      { start: 120, linesBelow: 12, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 2: 然后这个报错解决下\x1b[0m' },
      { start: 108, linesBelow: 24, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 2: 然后这个报错解决下\x1b[0m' },
      { start: 90, linesBelow: 42, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 2: 然后这个报错解决下\x1b[0m' },
      { start: 66, linesBelow: 66, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      { start: 60, linesBelow: 72, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      { start: 54, linesBelow: 78, turns: 2, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      { start: 48, linesBelow: 84, turns: 2, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      // Rapid reversal down then back up
      { start: 54, linesBelow: 78, turns: 2, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      { start: 42, linesBelow: 90, turns: 2, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      { start: 36, linesBelow: 96, turns: 2, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      { start: 27, linesBelow: 105, turns: 3, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      { start: 21, linesBelow: 111, turns: 3, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      // Scroll back down to bottom in rapid steps
      { start: 36, linesBelow: 96, turns: 2, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      { start: 60, linesBelow: 72, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 1: 排查滚动历史叠加问题\x1b[0m' },
      { start: 84, linesBelow: 48, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 2: 然后这个报错解决下\x1b[0m' },
      { start: 108, linesBelow: 24, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 2: 然后这个报错解决下\x1b[0m' },
      { start: 126, linesBelow: 6, turns: 1, sticky: '\x1b[1m\x1b[34m> Turn 2: 然后这个报错解决下\x1b[0m' },
    ];

    for (const step of scrollSequence) {
      stitcher.ingestFrame(makeScrolledFrame(step.start, step.sticky, step.linesBelow, step.turns));
      const snap = stitcher.getSnapshot();
      // NEVER leak ↓ N lines or composer attachment bar into body, and NEVER put ↓ N lines into bottomChrome!
      expect(snap.bodyLines.some((l) => /↓\s*\d+\s+lines/i.test(l.raw))).toBe(false);
      expect(snap.bodyLines.some((l) => l.raw.includes('1 media attached'))).toBe(false);
      expect(snap.bottomChrome.some((l) => /↓\s*\d+\s+lines/i.test(l))).toBe(false);
      expect(snap.bottomChrome).toHaveLength(5);
      expect(snap.bottomChrome[0]).toContain('1 media attached');
      expect(snap.topChrome).toEqual([]);
      // Remote body row range strictly excludes sticky overlay (rows 0..1) and ↓ badge (row 50)
      const range = stitcher.getRemoteBodyRowRange();
      expect(range.startRow0).toBe(2);
      expect(range.endRow0).toBe(49);
      expect(range.midRow1).toBe(26);
    }

    // Return all the way to live bottom (↓ badge and sticky overlay both disappear)
    stitcher.ingestFrame(makeLiveBottomFrame());
    stitcher.scrollToBottom();
    const finalSnap = stitcher.getSnapshot();
    expect(finalSnap.bodyLines.some((l) => /↓\s*\d+\s+lines/i.test(l.raw))).toBe(false);
    expect(finalSnap.bodyLines.some((l) => l.raw.includes('1 media attached'))).toBe(false);
    expect(finalSnap.bodyLines).toHaveLength(TOTAL - 21); // exact contiguous lines 21..179 with 0 gaps/dupes!
    expect(finalSnap.bodyLines[0].raw).toContain('Transcript row 021:');
    expect(finalSnap.bodyLines[finalSnap.bodyLines.length - 1].raw).toContain('Transcript row 179:');

    const liveVp = stitcher.renderViewport({ viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(liveVp.isAtLiveBottom).toBe(true);
    expect(liveVp.topChromeRows).toBe(0);
    expect(liveVp.bottomChromeRows).toBe(5);
    expect(liveVp.lines).toHaveLength(HEIGHT);
    expect(liveVp.lines.some((l) => /↓\s*\d+\s+lines/i.test(l))).toBe(false);
    expect(liveVp.lines.filter((l) => l.includes('1 media attached'))).toHaveLength(1);
    expect(liveVp.cursorInViewport).toBe(true);
    expect(liveVp.cursorViewportRow).toBe(53);
  });

  it('synthesizes local viewport-synced sticky top prompt across 36-row proactive remote prefetch, turn boundaries, and assistant blockquotes (Bug 2 regression)', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const WIDTH = 120;
    const HEIGHT = 30;
    const FULL_DIVIDER = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const TURN_DIVIDER = `\x1b[90m${'─'.repeat(60)}\x1b[39m`;
    const BOTTOM = [
      FULL_DIVIDER,
      '\x1b[94m>\x1b[39m',
      FULL_DIVIDER,
      '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m',
    ]; // 4 rows (26..29)
    const LIVE_BODY_H = HEIGHT - BOTTOM.length; // 26 rows (0..25)
    const SCROLLED_BODY_H = LIVE_BODY_H - 3; // 23 rows (2..24) when 2-row sticky + 1-row ↓ badge active

    const TURN1_PROMPT = '\x1b[1m\x1b[34m> Turn 1: 初始化并排查终端配置\x1b[0m';
    const TURN2_PROMPT = '\x1b[1m\x1b[34m> 然后这个报错解决下\x1b[0m';
    const TURN3_PROMPT = '\x1b[1m\x1b[34m> 帮我验证一下最终修复效果\x1b[0m';

    // Build 150-line 3-turn transcript with assistant blockquotes that MUST NOT be treated as user prompts
    const history: string[] = [];
    history.push(TURN1_PROMPT); // idx 0
    history.push(''); // idx 1
    for (let i = 2; i < 49; i++) {
      if (i === 15) history.push('  > indented assistant markdown blockquote should never become sticky');
      else if (i === 20) history.push('\x1b[90m> dim/gray assistant blockquote should never become sticky\x1b[39m');
      else if (i === 25) history.push('\x1b[2m> faint assistant blockquote should never become sticky\x1b[0m');
      else if (i === 30) history.push('> plain col-0 quote without turn divider should never become sticky');
      else history.push(`  T1 response line ${String(i).padStart(3, '0')}`);
    }
    history.push(TURN_DIVIDER); // idx 49
    history.push(TURN2_PROMPT); // idx 50
    history.push('\x1b[37m  ▸ 📎 1 image(s) (645 KB)  (ctrl+o to expand)\x1b[39m'); // idx 51
    history.push(''); // idx 52
    for (let i = 53; i < 99; i++) {
      history.push(`  T2 response line ${String(i).padStart(3, '0')}`);
    }
    history.push(TURN_DIVIDER); // idx 99
    history.push(TURN3_PROMPT); // idx 100
    history.push(''); // idx 101
    for (let i = 102; i < 150; i++) {
      history.push(`  T3 response line ${String(i).padStart(3, '0')}`);
    }

    const totalLines = history.length; // 150
    const makeFrameAt = (startIdx: number, atLiveBottom: boolean): AltScrollFrameInput => {
      if (atLiveBottom) {
        return {
          paneKey: 'local::%agy-bug2',
          width: WIDTH,
          height: HEIGHT,
          lines: [...history.slice(totalLines - LIVE_BODY_H, totalLines), ...BOTTOM],
          cursorX: 2,
          cursorY: 27,
          cursorVisible: true,
          alternateOn: true,
        };
      }
      // Compute what remote agy displays as its sticky top prompt for `startIdx`
      let remoteSticky: string | null = null;
      if (startIdx > 100) remoteSticky = TURN3_PROMPT;
      else if (startIdx > 50) remoteSticky = TURN2_PROMPT;
      else if (startIdx > 0) remoteSticky = TURN1_PROMPT;

      const bodyH = remoteSticky ? SCROLLED_BODY_H : LIVE_BODY_H - 1;
      const linesBelow = Math.max(1, totalLines - (startIdx + bodyH));
      const badge = `${' '.repeat(WIDTH - 22)}\x1b[94m↓\x1b[90m ${linesBelow} lines · 1 turn\x1b[39m`;
      const topOverlay = remoteSticky ? [remoteSticky, FULL_DIVIDER] : [];
      return {
        paneKey: 'local::%agy-bug2',
        width: WIDTH,
        height: HEIGHT,
        lines: [...topOverlay, ...history.slice(startIdx, startIdx + bodyH), badge, ...BOTTOM],
        cursorX: 2,
        cursorY: 27,
        cursorVisible: true,
        alternateOn: true,
      };
    };

    // Frame 0: Live bottom (lines 124..149, NO sticky overlay at live bottom!)
    stitcher.ingestFrame(makeFrameAt(totalLines - LIVE_BODY_H, true));
    const vpLive0 = stitcher.renderViewport({ viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(vpLive0.isAtLiveBottom).toBe(true);
    expect(vpLive0.topChromeRows).toBe(0);
    expect(vpLive0.lines).toHaveLength(HEIGHT);
    expect(vpLive0.lines[0]).toContain('T3 response line 124');

    // Remote scrolls UP into Turn 2 (start=114 -> 104 -> 94 -> 84 -> 74 -> 64), and user scrolls locally to T2 line 080!
    for (const start of [114, 104, 94, 84, 74, 64]) {
      stitcher.ingestFrame(makeFrameAt(start, false));
    }
    // Anchor local viewport right at T2 response line 080 (`bodyIdx = 80 - 64 = 16`)
    // Scroll up from bottom until top body row is T2 response line 080
    let guard = 0;
    while (guard++ < 100) {
      const cur = stitcher.renderViewport({ viewportRows: HEIGHT, chromeMode: 'pinned' });
      const firstBodyLine = cur.lines[cur.topChromeRows];
      if (firstBodyLine.includes('T2 response line 080')) break;
      stitcher.scrollByVisualRows(1, { viewportRows: HEIGHT, chromeMode: 'pinned' });
    }
    const vpAtT2 = stitcher.renderViewport({ viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(vpAtT2.topChromeRows).toBe(2);
    expect(vpAtT2.lines[0]).toContain('然后这个报错解决下'); // Exact Turn 2 prompt!
    expect(vpAtT2.lines[2]).toContain('T2 response line 080');
    const anchorLineIdAtT2 = stitcher.getSnapshot().anchor?.lineId;
    expect(anchorLineIdAtT2).toBeGreaterThan(0);

    // NOW simulate 36+ row proactive remote prefetch scrolling remote agy ALL THE WAY into Turn 1
    // (crossing the Turn 2 -> Turn 1 boundary: 64 -> 56 -> 48 -> 40 -> 32 -> 24 -> 16 -> 8 -> 0)!
    for (const start of [56, 48, 40, 32, 24, 16, 8, 0]) {
      stitcher.ingestFrame(makeFrameAt(start, false));
      const vpDuringPrefetch = stitcher.renderViewport({ viewportRows: HEIGHT, chromeMode: 'pinned' });
      // Local anchor stays ROCK-SOLID on T2 response line 080 (zero scroll jump!)
      expect(stitcher.getSnapshot().anchor?.lineId).toBe(anchorLineIdAtT2);
      expect(vpDuringPrefetch.lines).toHaveLength(HEIGHT);
      expect(vpDuringPrefetch.visualRowMap).toHaveLength(HEIGHT);
      // Sticky header MUST STILL show Turn 2 (`然后这个报错解决下`) — NEVER prematurely show Turn 1
      // ("都还没翻到就显示") and NEVER vanish across the boundary ("要么就不显示")!
      expect(vpDuringPrefetch.topChromeRows).toBe(2);
      expect(vpDuringPrefetch.lines[0]).toContain('然后这个报错解决下');
      expect(vpDuringPrefetch.lines[2]).toContain('T2 response line 080');
      // ZERO sticky overlay duplicates in body (0 before history[50] enters body, strictly 1 once it does)!
      expect(
        stitcher.getSnapshot().bodyLines.filter((b) => b.raw.includes('然后这个报错解决下'))
      ).toHaveLength(start <= 50 ? 1 : 0);
    }

    // Now user scrolls UP locally from T2 line 080 across Turn 2 prompt (idx 50) into Turn 1 (idx 35..0)
    const stepToT1Mid = stitcher.scrollByVisualRows(45, { viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(stepToT1Mid.viewport.topChromeRows).toBe(2);
    expect(stepToT1Mid.viewport.lines[0]).toContain('Turn 1: 初始化并排查终端配置'); // NOT any assistant blockquote!
    expect(stepToT1Mid.viewport.lines[0]).not.toContain('blockquote');
    expect(stepToT1Mid.viewport.lines[2]).toContain('T1 response line 035');

    // Scroll all the way to the VERY TOP (idx 0 = Turn 1 prompt itself):
    // Sticky header MUST turn OFF (topChromeRows === 0) so Turn 1 prompt is NEVER duplicated!
    const stepToTop = stitcher.scrollByVisualRows(100, { viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(stepToTop.viewport.topChromeRows).toBe(0);
    expect(stepToTop.viewport.lines).toHaveLength(HEIGHT);
    expect(stepToTop.viewport.lines[0]).toContain('Turn 1: 初始化并排查终端配置');
    expect(stepToTop.viewport.lines.filter((l) => l.includes('Turn 1: 初始化并排查终端配置'))).toHaveLength(1);

    // Scroll DOWN 1 row -> Turn 1 prompt scrolls off top -> sticky turns ON smoothly with Turn 1!
    const stepDown1 = stitcher.scrollByVisualRows(-1, { viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(stepDown1.consumedRows).toBe(-1);
    expect(stepDown1.remainingRows).toBe(0);
    expect(stepDown1.viewport.topChromeRows).toBe(2);
    expect(stepDown1.viewport.lines[0]).toContain('Turn 1: 初始化并排查终端配置');
    expect(stepDown1.viewport.lines).toHaveLength(HEIGHT);

    // Scroll DOWN locally into Turn 3 (while remote is STILL scrolled up at start=0 in Turn 1!):
    // Sticky MUST immediately update to Turn 3 (`帮我验证一下最终修复效果`)!
    const stepToT3 = stitcher.scrollByVisualRows(-108, { viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(stepToT3.viewport.topChromeRows).toBe(2);
    expect(stepToT3.viewport.lines[0]).toContain('帮我验证一下最终修复效果');
    expect(stepToT3.viewport.lines[2]).toContain('T3 response line 109');
    expect(stepToT3.viewport.lines).toHaveLength(HEIGHT);

    // Sync remote back down to live bottom -> live bottom renders NO sticky top header!
    for (const start of [16, 32, 48, 64, 80, 96, 112]) {
      stitcher.ingestFrame(makeFrameAt(start, false));
    }
    stitcher.ingestFrame(makeFrameAt(totalLines - LIVE_BODY_H, true));
    stitcher.scrollToBottom();
    const vpBackLive = stitcher.renderViewport({ viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(vpBackLive.isAtLiveBottom).toBe(true);
    expect(vpBackLive.topChromeRows).toBe(0);
    expect(vpBackLive.lines).toHaveLength(HEIGHT);
    expect(vpBackLive.lines[0]).toContain('T3 response line 124');
  });

  it('handles cold-start scrolled-up agy pane (go2:3.3 layout), single-line CJK sticky truncation, inline overscan, 0<->2 anchor stability, and head eviction', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 45 });
    const WIDTH = 213;
    const HEIGHT = 26;
    const LONG_CJK_PROMPT =
      '\x1b[1m\x1b[34m> 帮我将go2_rl_lab_dev中做下pull，然后我想在当前xml的mixed中的climb里面加上长椅这种障碍，你看看能否帮我加上并且跑完完整验证与射线审计\x1b[0m';
    const FULL_DIVIDER = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const BOTTOM = [
      '─'.repeat(WIDTH),
      '\x1b[94m>\x1b[39m',
      FULL_DIVIDER,
      '  ● Swarm(Go2 MuJoCo)  Done · 6 posts · alt+s board',
      '─'.repeat(WIDTH),
      '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m',
    ]; // 6 rows (20..25)
    const BADGE = `${' '.repeat(WIDTH - 22)}\x1b[94m↓\x1b[90m 24 lines · 1 turn\x1b[39m`;
    const BODY_H = HEIGHT - 2 - 1 - BOTTOM.length; // 17 body rows (rows 2..18)

    const coldBody = Array.from(
      { length: BODY_H },
      (_, i) => `  MuJoCo validation row ${String(i + 20).padStart(2, '0')}: mixed.xml & climb.xml pass`
    );

    // Cold-start on ALREADY scrolled-up pane (no prior live bottom frame!)
    const r0 = stitcher.ingestFrame({
      paneKey: 'local::%go2-3-3',
      width: WIDTH,
      height: HEIGHT,
      lines: [LONG_CJK_PROMPT, FULL_DIVIDER, ...coldBody, BADGE, ...BOTTOM],
      cursorX: 2,
      cursorY: 21, // '>'
      cursorVisible: true,
      alternateOn: true,
    });
    expect(r0.outcome).toBe('init');
    expect(r0.remoteScrolledUp).toBe(true); // recognized from ↓ 24 lines!
    expect(stitcher.getSnapshot().headStickyPrompt).toBe(LONG_CJK_PROMPT);
    expect(stitcher.getSnapshot().bodyLines).toHaveLength(BODY_H);
    expect(stitcher.getSnapshot().bodyLines.some((b) => b.raw.includes('24 lines'))).toBe(false);
    expect(stitcher.getRemoteBodyRowRange()).toEqual({
      startRow0: 2,
      endRow0: 18,
      startRow1: 3,
      endRow1: 19,
      midRow1: 11,
    });

    // Narrow desktop wrapCols = 60 in pinned mode: sticky prompt truncates cleanly to STRICTLY 1 row (+ 1 divider = 2 rows)!
    const vpNarrow = stitcher.renderViewport({
      viewportRows: HEIGHT,
      wrapCols: 60,
      chromeMode: 'pinned',
    });
    expect(vpNarrow.topChromeRows).toBe(2);
    expect(vpNarrow.lines).toHaveLength(HEIGHT);
    expect(vpNarrow.visualRowMap).toHaveLength(HEIGHT);
    expect(vpNarrow.lines[0]).toContain('…');
    expect(vpNarrow.cursorInViewport).toBe(true);
    expect(vpNarrow.cursorViewportRow).toBe(HEIGHT - BOTTOM.length + 1);

    // Mobile inline mode + overscanRows = 4: topChromeRows === 0, exact viewportRows + 2*overscanRows, 0 leaked overlays!
    const vpMobile = stitcher.renderViewport({
      viewportRows: 16,
      wrapCols: 50,
      chromeMode: 'inline',
      overscanRows: 4,
    });
    expect(vpMobile.effectiveChromeMode).toBe('inline');
    expect(vpMobile.topChromeRows).toBe(0);
    expect(vpMobile.overscanRows).toBe(4);
    expect(vpMobile.lines).toHaveLength(24);
    expect(vpMobile.visualRowMap).toHaveLength(24);
    expect(vpMobile.lines.some((l) => l.includes('24 lines'))).toBe(false);

    // In-place sticky overlay disappearance (`2 -> 0`, bodyDelta = 0, absShift = -2) exposes 3 more rows without reset or duplication!
    const extra3 = [
      '  MuJoCo validation row 37: tail A',
      '  MuJoCo validation row 38: tail B',
      '  MuJoCo validation row 39: tail C',
    ];
    const rUnoverlay = stitcher.ingestFrame({
      paneKey: 'local::%go2-3-3',
      width: WIDTH,
      height: HEIGHT,
      lines: [...coldBody, ...extra3, ...BOTTOM],
      cursorX: 2,
      cursorY: 21,
      cursorVisible: true,
      alternateOn: true,
    });
    expect(rUnoverlay.outcome).toBe('updated');
    expect(stitcher.getBodyLineCount()).toBe(BODY_H + 3);
    expect(stitcher.getSnapshot().bodyLines.filter((l) => l.raw.includes('row 20:'))).toHaveLength(1);
    expect(stitcher.isRemoteScrolledUp()).toBe(false);

    // Head eviction preserves latest evicted user prompt inside `headStickyHeader`!
    const stitcher2 = new AltScrollStitcher({ maxBodyLines: 40 });
    const H2 = 20;
    const B2 = ['─'.repeat(80), '> ', '─'.repeat(80), '-- INSERT --'];
    const BH2 = H2 - B2.length; // 16
    const promptTurnA = '\x1b[1m\x1b[34m> Turn A: evicted into headStickyHeader\x1b[0m';
    const streamHistory = [
      promptTurnA,
      ...Array.from({ length: 60 }, (_, i) => `Stream line ${String(i + 1).padStart(3, '0')}: output`),
    ];
    stitcher2.ingestFrame({
      paneKey: 'local::%evict',
      width: 80,
      height: H2,
      lines: [...streamHistory.slice(0, BH2), ...B2],
      cursorX: 2,
      cursorY: 17,
      alternateOn: true,
    });
    // Stream forward past maxBodyLines=40 so idx 0 (`promptTurnA`) is evicted from the head!
    for (let start = 4; start <= 44; start += 4) {
      stitcher2.ingestFrame({
        paneKey: 'local::%evict',
        width: 80,
        height: H2,
        lines: [...streamHistory.slice(start, start + BH2), ...B2],
        cursorX: 2,
        cursorY: 17,
        alternateOn: true,
      });
    }
    expect(stitcher2.getBodyLineCount()).toBe(40);
    expect(stitcher2.getSnapshot().bodyLines.some((b) => b.raw === promptTurnA)).toBe(false);
    expect(stitcher2.getSnapshot().headStickyPrompt).toBe(promptTurnA);

    // Scrolling up locally into the remaining buffer still displays Turn A via headStickyHeader,
    // and toggling 0 <-> 2 on scrollByVisualRows preserves exact anchor stability!
    const up1 = stitcher2.scrollByVisualRows(5, { viewportRows: H2, chromeMode: 'pinned' });
    expect(up1.consumedRows).toBe(5);
    expect(up1.remainingRows).toBe(0);
    expect(up1.viewport.topChromeRows).toBe(2);
    expect(up1.viewport.lines[0]).toContain('Turn A: evicted into headStickyHeader');
    expect(up1.viewport.lines).toHaveLength(H2);
    const savedAnchor = stitcher2.getSnapshot().anchor;
    const rerender = stitcher2.renderViewport({ viewportRows: H2, chromeMode: 'pinned' });
    expect(rerender.topVisualRow).toBe(up1.viewport.topVisualRow);
    expect(rerender.lines[2]).toBe(up1.viewport.lines[2]);
    expect(stitcher2.getSnapshot().anchor).toEqual(savedAnchor);
  });

  it('excludes multi-line + attachment sticky top overlays (4-row <-> 2-row transitions) without jittering synthesized 2-row sticky height or leaking lines', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const WIDTH = 120;
    const HEIGHT = 26;
    const FULL_DIV = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const BOTTOM = [
      FULL_DIV,
      '\x1b[94m>\x1b[39m',
      FULL_DIV,
      '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m',
    ]; // 4 rows (22..25)

    const history = Array.from(
      { length: 80 },
      (_, i) => `  Body output row ${String(i).padStart(2, '0')}: multi-line sticky overlay transition check`
    );
    const makeBadge = (n: number) => `${' '.repeat(WIDTH - 20)}\x1b[94m↓\x1b[90m ${n} lines · 1 turn\x1b[39m`;

    // Frame 0: 4-row remote sticky overlay (2-line wrapped prompt + ▸ 📎 attachment + divider) + 17 body rows + 1 badge + 4 bottom = 26
    const sticky4 = [
      '\x1b[1m\x1b[34m> Multi-line prompt first line with image attachment\x1b[0m',
      '\x1b[1m\x1b[34m  second wrapped line of the same user prompt\x1b[0m',
      '\x1b[37m  ▸ 📎 1 image(s) (645 KB)  (ctrl+o to expand)\x1b[39m',
      FULL_DIV,
    ];
    const r0 = stitcher.ingestFrame({
      paneKey: 'local::%multiline-sticky',
      width: WIDTH,
      height: HEIGHT,
      lines: [...sticky4, ...history.slice(40, 57), makeBadge(23), ...BOTTOM],
      cursorX: 2,
      cursorY: 23,
      alternateOn: true,
    });
    expect(r0.outcome).toBe('init');
    expect(stitcher.getRemoteBodyRowRange()).toEqual({
      startRow0: 4,
      endRow0: 20,
      startRow1: 5,
      endRow1: 21,
      midRow1: 13,
    });
    const vp0 = stitcher.renderViewport({ viewportRows: HEIGHT, chromeMode: 'pinned' });
    // Synthesized sticky header is strictly 2 rows (first prompt line + divider), NEVER 4!
    expect(vp0.topChromeRows).toBe(2);
    expect(vp0.lines).toHaveLength(HEIGHT);
    expect(vp0.lines[0]).toContain('Multi-line prompt first line');
    expect(stitcher.getSnapshot().bodyLines.some((b) => b.raw.includes('second wrapped line'))).toBe(false);
    expect(stitcher.getSnapshot().bodyLines.some((b) => b.raw.includes('1 image(s)'))).toBe(false);

    // Frame 1: Scroll UP 6 lines into earlier turn whose remote sticky overlay is 2 rows (19 body rows: 34..52)
    const sticky2 = ['\x1b[1m\x1b[34m> Earlier short prompt\x1b[0m', FULL_DIV];
    const r1 = stitcher.ingestFrame({
      paneKey: 'local::%multiline-sticky',
      width: WIDTH,
      height: HEIGHT,
      lines: [...sticky2, ...history.slice(34, 53), makeBadge(27), ...BOTTOM],
      cursorX: 2,
      cursorY: 23,
      alternateOn: true,
    });
    expect(r1.outcome).toBe('scrolled_up');
    expect(r1.prependedLines).toBe(6);
    expect(stitcher.getRemoteBodyRowRange()).toEqual({
      startRow0: 2,
      endRow0: 20,
      startRow1: 3,
      endRow1: 21,
      midRow1: 12,
    });
    expect(stitcher.getSnapshot().bodyLines).toHaveLength(23); // 34..56 contiguous, zero leaked sticky rows!
    expect(stitcher.getSnapshot().bodyLines[0].raw).toContain('Body output row 34:');
    expect(stitcher.getSnapshot().bodyLines[22].raw).toContain('Body output row 56:');
    const vp1 = stitcher.renderViewport({ viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(vp1.topChromeRows).toBe(2);
    expect(vp1.lines).toHaveLength(HEIGHT);
    expect(vp1.lines[0]).toContain('Earlier short prompt');
  });

  it('continuously re-wraps soft-wrapped bottomChrome composer input (213 -> 171) with exact cursor & remote click segment mapping', () => {
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const WIDTH = 213;
    const WRAP_COLS = 171;
    const HEIGHT = 30;
    const DIV = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;

    // 212-col raw composer line 0 ending in `中` + 2-space indented continuation `  英文`
    const rawR0 = `\x1b[94m>\x1b[39m 这个APP首页${'测'.repeat(75)}A这些删了，上下紧凑一些最好用户打开不用滚轮条，中`;
    const rawR1 = '  英文';
    const bottomChrome = [
      DIV, // remote row 25
      rawR0, // remote row 26
      rawR1, // remote row 27
      DIV, // remote row 28
      '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m', // remote row 29
    ];
    const body = makeHistoryBody(40, 15, HEIGHT - bottomChrome.length); // 25 rows (0..24)

    stitcher.ingestFrame({
      paneKey: 'local::%composer-reflow',
      width: WIDTH,
      height: HEIGHT,
      lines: [...body, ...bottomChrome],
      cursorX: 6, // right after `  英文`
      cursorY: 27, // rawR1
      cursorVisible: true,
      alternateOn: true,
    });

    const vp = stitcher.renderViewport({
      viewportRows: HEIGHT,
      wrapCols: WRAP_COLS,
      chromeMode: 'pinned',
    });

    const strip = (s: string) => s.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '');

    // bottomChrome has 1 topDiv + 2 joined composer rows (NOT 3!) + 1 botDiv + 1 footer = 5 visual rows
    expect(vp.bottomChromeRows).toBe(5);
    expect(vp.lines).toHaveLength(HEIGHT);
    expect(vp.visualRowMap).toHaveLength(HEIGHT);

    const composerRow0Idx = HEIGHT - 4;
    const composerRow1Idx = HEIGHT - 3;
    const composerRow1Plain = strip(vp.lines[composerRow1Idx]);
    expect(strip(vp.lines[composerRow0Idx]).startsWith('> 这个APP首页')).toBe(true);
    expect(composerRow1Plain.endsWith('滚轮条，中英文')).toBe(true);
    expect(vp.visualRowMap[composerRow1Idx].softWrapped).toBe(true);

    // Cursor at remote (27, 6) lands on composerRow1Idx right after `英文`!
    let row1DisplayWidth = 0;
    for (const ch of composerRow1Plain) {
      row1DisplayWidth += ch.codePointAt(0)! > 0x2e80 ? 2 : 1;
    }
    expect(vp.cursorInViewport).toBe(true);
    expect(vp.cursorViewportRow).toBe(composerRow1Idx);
    expect(vp.cursorViewportCol).toBe(row1DisplayWidth);

    // Remote click mapping via `resolveVisualCellToLogical` translates segments to real remote rows 26 vs 27!
    const mapRow1 = vp.visualRowMap[composerRow1Idx];
    expect(resolveVisualCellToLogical(mapRow1, row1DisplayWidth - 6)).toEqual({
      logicalLine: 26,
      logicalCol: 210,
    });
    expect(resolveVisualCellToLogical(mapRow1, row1DisplayWidth - 4)).toEqual({
      logicalLine: 27,
      logicalCol: 2,
    });
  });

  it('keeps sticky top prompt rows 0-1 byte-identical with topChromeRows===2 across markRemoteAtBottom and consecutive composer keystrokes (sticky flicker regression)', () => {
    const WIDTH = 213;
    const HEIGHT = 30;
    const FULL_DIVIDER = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const TURN_DIVIDER = `\x1b[90m${'─'.repeat(60)}\x1b[39m`;
    const STICKY_PROMPT =
      '\x1b[1m\x1b[34m> 帮我看看目前使用的go2的模型为什么狗头的雷达这里没有加上碰撞\x1b[0m';
    const BADGE = `${' '.repeat(WIDTH - 22)}\x1b[94m↓\x1b[90m 12 lines · 1 turn\x1b[39m`;

    const makeBottom = (typed: string) => [
      FULL_DIVIDER,
      `\x1b[94m>\x1b[39m 你看看go2 rl lab${typed}`,
      FULL_DIVIDER,
      '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m',
    ]; // 4 rows

    // 23 body rows (rows 2..24) when 2-row sticky + 1-row badge + 4-row bottom = 30 rows
    const scrolledBody = [
      '',
      '  \x1b[1m2. 正确修法（有碰撞、零额外质量）\x1b[0m',
      '  因为 base_link 已经显式声明了 <inertial ... mass="6.921" .../>',
      '    <geom name="head_lower_collision" size="0.047" pos="0.293 0 -0.06"/>',
      '  这样就能完整恢复狗头下巴 4D 雷达碰撞（与训练 URDF / USD 严格对齐）。',
      '  需要我现在帮你把这行补上并跑一遍 MuJoCo 验证吗？',
      '',
      TURN_DIVIDER,
      '\x1b[1m\x1b[34m> 修复好这个内容\x1b[0m',
      '',
      '○ Thought for 30.1s (Initial calculation erroneously included static terrain)',
      '● Edited 1 file (go2_d435i_mid360_wifi.xml)',
      '● Ran 2 commands (1 failed) (ctrl+o to expand)',
      '',
      '  已在 unitree_robots/go2/go2_d435i_mid360_wifi.xml:112-115 的 base_link 下补回碰撞球',
      '    <geom name="head_lower_collision" size="0.047" pos="0.293 0 -0.06"/>',
      '',
      '  \x1b[1m验证结果\x1b[0m',
      '  • 碰撞几何生效：MuJoCo 实载确认 head_lower_collision 挂载在 base_link 下。',
      '  • 质量与质心零变化：躯干总重保持 7.954457 kg。',
      '  • 仿真测试通过：mixed.xml & stones.xml 均通过。',
      '  • 射线雷达检查：无穿透异常。',
      '  • 总结：修复已完成。',
    ];
    expect(scrolledBody).toHaveLength(23);

    // Case 1: Cold-started scrolled-up agy pane (remoteHasDownScrollBadge=true) + wrapped desktop cols (120)
    // Even if markRemoteAtBottom() is invoked before each incoming keystroke delta, topChromeRows MUST
    // stay 2 (never 2 -> 0 -> 2) and rows 0..1 MUST stay byte-for-byte identical!
    const stitcherScrolled = new AltScrollStitcher({ maxBodyLines: 400 });
    const makeScrolledFrame = (typed: string): AltScrollFrameInput => ({
      paneKey: 'local::%go2-sticky-flicker',
      width: WIDTH,
      height: HEIGHT,
      lines: [STICKY_PROMPT, FULL_DIVIDER, ...scrolledBody, BADGE, ...makeBottom(typed)],
      cursorX: 18 + typed.length,
      cursorY: HEIGHT - 3,
      cursorVisible: true,
      alternateOn: true,
    });

    stitcherScrolled.ingestFrame(makeScrolledFrame(''));
    const vpInit = stitcherScrolled.renderViewport({
      viewportRows: HEIGHT,
      wrapCols: 120,
      chromeMode: 'pinned',
    });
    expect(vpInit.topChromeRows).toBe(2);
    expect(vpInit.lines[0]).toContain('帮我看看目前使用的go2的模型');
    const baselineRow0 = vpInit.lines[0];
    const baselineRow1 = vpInit.lines[1];
    let prevLines = vpInit.lines;

    let typed = '';
    for (const ch of 'abcdefghij') {
      // Even an explicit markRemoteAtBottom() must preserve sticky overlay while prevStickyTopCount > 0
      stitcherScrolled.markRemoteAtBottom();
      const vpAfterMark = stitcherScrolled.renderViewport({
        viewportRows: HEIGHT,
        wrapCols: 120,
        chromeMode: 'pinned',
      });
      expect(vpAfterMark.topChromeRows).toBe(2);
      expect(vpAfterMark.lines[0]).toBe(baselineRow0);
      expect(vpAfterMark.lines[1]).toBe(baselineRow1);

      typed += ch;
      const res = stitcherScrolled.ingestFrame(makeScrolledFrame(typed));
      expect(res.outcome).toBe('updated');
      expect(res.shift).toBe(0);

      const vpNext = stitcherScrolled.renderViewport({
        viewportRows: HEIGHT,
        wrapCols: 120,
        chromeMode: 'pinned',
      });
      expect(vpNext.topChromeRows).toBe(2);
      expect(vpNext.lines[0]).toBe(baselineRow0);
      expect(vpNext.lines[1]).toBe(baselineRow1);
      // Strictly 1 changed row (the bottom composer row) across the entire viewport!
      const changedIndices = vpNext.lines
        .map((line, i) => (line !== prevLines[i] ? i : -1))
        .filter((i) => i >= 0);
      expect(changedIndices).toEqual([HEIGHT - 3]);
      prevLines = vpNext.lines;
    }

    // Case 2: Live bottom WITH remote sticky top header present (NO ↓ badge, isAtLiveBottom === true)
    const stitcherLiveSticky = new AltScrollStitcher({ maxBodyLines: 400 });
    const liveStickyBody = [...scrolledBody, '  • 附注：等待下一条指令。']; // 24 rows (2..25)
    const makeLiveStickyFrame = (t: string): AltScrollFrameInput => ({
      paneKey: 'local::%go2-live-sticky',
      width: WIDTH,
      height: HEIGHT,
      lines: [STICKY_PROMPT, FULL_DIVIDER, ...liveStickyBody, ...makeBottom(t)],
      cursorX: 18 + t.length,
      cursorY: HEIGHT - 3,
      cursorVisible: true,
      alternateOn: true,
    });

    stitcherLiveSticky.ingestFrame(makeLiveStickyFrame(''));
    const vpLive0 = stitcherLiveSticky.renderViewport({
      viewportRows: HEIGHT,
      wrapCols: null,
      chromeMode: 'pinned',
    });
    expect(vpLive0.isAtLiveBottom).toBe(true);
    expect(vpLive0.topChromeRows).toBe(2);
    const liveRow0 = vpLive0.lines[0];
    const liveRow1 = vpLive0.lines[1];
    let prevLiveLines = vpLive0.lines;

    typed = '';
    for (const ch of 'abcdefghij') {
      stitcherLiveSticky.markRemoteAtBottom();
      const vpMark = stitcherLiveSticky.renderViewport({
        viewportRows: HEIGHT,
        wrapCols: null,
        chromeMode: 'pinned',
      });
      expect(vpMark.isAtLiveBottom).toBe(true);
      expect(vpMark.topChromeRows).toBe(2);
      expect(vpMark.lines[0]).toBe(liveRow0);
      expect(vpMark.lines[1]).toBe(liveRow1);

      typed += ch;
      const res = stitcherLiveSticky.ingestFrame(makeLiveStickyFrame(typed));
      expect(res.outcome).toBe('updated');
      const vpNext = stitcherLiveSticky.renderViewport({
        viewportRows: HEIGHT,
        wrapCols: null,
        chromeMode: 'pinned',
      });
      expect(vpNext.isAtLiveBottom).toBe(true);
      expect(vpNext.topChromeRows).toBe(2);
      expect(vpNext.lines[0]).toBe(liveRow0);
      expect(vpNext.lines[1]).toBe(liveRow1);
      const changed = vpNext.lines
        .map((line, i) => (line !== prevLiveLines[i] ? i : -1))
        .filter((i) => i >= 0);
      expect(changed).toEqual([HEIGHT - 3]);
      prevLiveLines = vpNext.lines;
    }

    // Case 3: Started at non-sticky live bottom (remoteWindowStart > 0 after streaming) -> scrolled up
    // so sticky top prompt appears when remoteWindowStart > 0 and no prompt exists in body[0..remoteWindowStart-1]
    const stitcherStreamed = new AltScrollStitcher({ maxBodyLines: 400 });
    const longReply = Array.from(
      { length: 40 },
      (_, i) => `  Turn 1 long reply row ${String(i).padStart(2, '0')}: details`
    );
    // Frame 0: live bottom without sticky (rows 10..35 -> 26 body rows)
    stitcherStreamed.ingestFrame({
      paneKey: 'local::%streamed-sticky',
      width: WIDTH,
      height: HEIGHT,
      lines: [...longReply.slice(10, 36), ...makeBottom('')],
      cursorX: 18,
      cursorY: HEIGHT - 3,
      alternateOn: true,
    });
    // Frame 1: streams 4 more rows (14..39) -> remoteWindowStart = 4
    stitcherStreamed.ingestFrame({
      paneKey: 'local::%streamed-sticky',
      width: WIDTH,
      height: HEIGHT,
      lines: [...longReply.slice(14, 40), ...makeBottom('')],
      cursorX: 18,
      cursorY: HEIGHT - 3,
      alternateOn: true,
    });
    expect(stitcherStreamed.getSnapshot().remoteWindowStart).toBe(4);
    // Frame 2: scrolls UP 2 rows (still remoteWindowStart = 2 > 0!) and remote displays sticky + ↓ badge
    stitcherStreamed.ingestFrame({
      paneKey: 'local::%streamed-sticky',
      width: WIDTH,
      height: HEIGHT,
      lines: [STICKY_PROMPT, FULL_DIVIDER, ...longReply.slice(12, 35), BADGE, ...makeBottom('a')],
      cursorX: 19,
      cursorY: HEIGHT - 3,
      alternateOn: true,
    });
    expect(stitcherStreamed.getSnapshot().remoteWindowStart).toBe(2);
    const vpStreamedSticky = stitcherStreamed.renderViewport({
      viewportRows: HEIGHT,
      chromeMode: 'pinned',
    });
    expect(vpStreamedSticky.topChromeRows).toBe(2);
    expect(vpStreamedSticky.lines[0]).toContain('帮我看看目前使用的go2的模型');

    // Once remote actually returns to non-sticky live bottom (no sticky overlay, no ↓ badge),
    // topChromeRows cleanly returns to 0!
    stitcherStreamed.ingestFrame({
      paneKey: 'local::%streamed-sticky',
      width: WIDTH,
      height: HEIGHT,
      lines: [...longReply.slice(14, 40), ...makeBottom('a')],
      cursorX: 19,
      cursorY: HEIGHT - 3,
      alternateOn: true,
    });
    const vpBackLive = stitcherStreamed.renderViewport({
      viewportRows: HEIGHT,
      chromeMode: 'pinned',
    });
    expect(vpBackLive.isAtLiveBottom).toBe(true);
    expect(vpBackLive.topChromeRows).toBe(0);
  });

  it('Scenario A: keeps zero leaked composer rows and stays at live bottom when /swarm autocomplete popup expands bottomChrome (6 -> 16 -> 6) covering bottom body rows', () => {
    const WIDTH = 213;
    const HEIGHT = 56;
    const WRAP_COLS = 174;
    const FULL_DIV = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const SWARM_BAR =
      '  ● Swarm(Fix Map Canvas Vertical Gap & Sync to go2_mt3…)  Done · 119 posts · alt+s board · alt+x dismiss';
    const FOOTER =
      '\x1b[1m-- INSERT --\x1b[0m \x1b[90mesc to cancel\x1b[39m                                                            \x1b[2mGemini Neon · xhigh\x1b[0m';
    const strip = (s: string) => s.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '');

    const makeNormalBottom = (promptText: string) => [
      FULL_DIV,
      `\x1b[94m>\x1b[39m ${promptText}`,
      FULL_DIV,
      SWARM_BAR,
      FULL_DIV,
      FOOTER,
    ]; // 6 rows

    const makePopupBottom = (promptText: string, itemCount: number, withSelectionArrow = false) => {
      const items = [
        `${withSelectionArrow ? '  ❯ ' : '    '}/swarm            Start or manage an agent swarm`,
        '    /swarm board      Open the swarm message board',
        '    /swarm status     Show swarm member status',
        '    /swarm add        Add a worker to the swarm',
        '    /swarm model      Switch a worker model',
        '    /swarm title      Set swarm title',
        '    /swarm kill       Kill a swarm worker',
        '    /swarm stop       Stop the active swarm',
        '    /swarm help       Show swarm help',
      ].slice(0, itemCount);
      return [
        FULL_DIV,
        `\x1b[94m>\x1b[39m ${promptText}`,
        FULL_DIV,
        ...items,
        FULL_DIV,
        SWARM_BAR,
        FULL_DIV,
        FOOTER,
      ];
    }; // 7 + itemCount rows (itemCount=9 => 16 rows!)

    const body50 = Array.from({ length: 50 }, (_, i) =>
      i === 49
        ? '● Structuring the binary layout with a fixed 64-byte header... 8s'
        : `  RA 循迹 transcript row ${String(i).padStart(2, '0')}: point cloud analysis output #${i}`
    );

    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });

    // Frame 0: Live bottom with 6-row bottomChrome (rows 50..55)
    const r0 = stitcher.ingestFrame({
      paneKey: 'local::%105-scenA',
      width: WIDTH,
      height: HEIGHT,
      lines: [...body50, ...makeNormalBottom('')],
      cursorX: 2,
      cursorY: 51,
      alternateOn: true,
    });
    expect(r0.outcome).toBe('init');
    expect(stitcher.getSnapshot().bottomChrome).toHaveLength(6);
    expect(stitcher.isAtLiveBottom()).toBe(true);
    const initialBodyIds = stitcher.getSnapshot().bodyLines.map((b) => b.id);

    // Frame 1: User types `/swarm` -> 16-row bottomChrome (rows 40..55) covers bottom 10 body rows
    const popup16 = makePopupBottom('/swarm\x1b[2m board\x1b[0m', 9, true);
    expect(popup16).toHaveLength(16);
    const regionsOpen = detectAltScreenOverlayRegions(
      [...body50.slice(0, 40), ...popup16],
      41,
      WIDTH
    );
    expect(regionsOpen.bottomChromeStart).toBe(40);
    expect(regionsOpen.bodyEndExclusive).toBe(40);

    const r1 = stitcher.ingestFrame({
      paneKey: 'local::%105-scenA',
      width: WIDTH,
      height: HEIGHT,
      lines: [...body50.slice(0, 40), ...popup16],
      cursorX: 8,
      cursorY: 41,
      alternateOn: true,
    });
    expect(r1.outcome).toBe('updated');
    expect(r1.remoteScrolledUp).toBe(false);
    expect(stitcher.getLinesBelowRemoteWindow()).toBe(0);
    expect(stitcher.isAtLiveBottom()).toBe(true);
    // All 50 body lines preserved with zero leaked composer rows!
    expect(stitcher.getBodyLineCount()).toBe(50);
    expect(stitcher.getSnapshot().bodyLines.map((b) => b.id)).toEqual(initialBodyIds);
    expect(stitcher.getSnapshot().bodyLines.some((b) => strip(b.raw).includes('/swarm board'))).toBe(false);
    expect(stitcher.getSnapshot().bottomChrome).toHaveLength(16);

    const vpOpen = stitcher.renderViewport({
      viewportRows: HEIGHT,
      wrapCols: WRAP_COLS,
      chromeMode: 'pinned',
    });
    expect(vpOpen.isAtLiveBottom).toBe(true);
    expect(vpOpen.remoteScrolledUp).toBe(false);
    expect(vpOpen.bottomChromeRows).toBe(16);
    expect(vpOpen.cursorInViewport).toBe(true);

    // Frame 2: Intermediate popup shrink (16 -> 10 rows) while typing
    const popup10 = makePopupBottom('/swarm b\x1b[2moard\x1b[0m', 3, true);
    expect(popup10).toHaveLength(10);
    const r2 = stitcher.ingestFrame({
      paneKey: 'local::%105-scenA',
      width: WIDTH,
      height: HEIGHT,
      lines: [...body50.slice(0, 46), ...popup10],
      cursorX: 10,
      cursorY: 47,
      alternateOn: true,
    });
    expect(r2.remoteScrolledUp).toBe(false);
    expect(stitcher.getBodyLineCount()).toBe(50);
    expect(stitcher.getLinesBelowRemoteWindow()).toBe(0);

    // Frame 3: User types `/swarm 可以的` -> popup closes (bottomChrome shrinks back to 6 rows),
    // AND the covered bottom body status line ticked 8s -> 10s while covered!
    const body50Updated = [...body50];
    body50Updated[49] = '● Structuring the binary layout with a fixed 64-byte header... 10s';
    const r3 = stitcher.ingestFrame({
      paneKey: 'local::%105-scenA',
      width: WIDTH,
      height: HEIGHT,
      lines: [...body50Updated, ...makeNormalBottom('/swarm 可以的')],
      cursorX: 15,
      cursorY: 51,
      alternateOn: true,
    });
    expect(r3.outcome).toBe('updated');
    expect(r3.remoteScrolledUp).toBe(false);
    expect(stitcher.getLinesBelowRemoteWindow()).toBe(0);
    expect(stitcher.isAtLiveBottom()).toBe(true);

    const snapClosed = stitcher.getSnapshot();
    expect(snapClosed.bottomChrome).toHaveLength(6);
    expect(snapClosed.bodyLines).toHaveLength(50);
    expect(snapClosed.bodyLines.map((b) => b.id)).toEqual(initialBodyIds);
    expect(snapClosed.bodyLines[49].raw).toContain('10s');
    // ZERO leaked `/swarm board` or full-width divider lines in body!
    expect(snapClosed.bodyLines.some((b) => strip(b.raw).includes('/swarm board'))).toBe(false);
    expect(snapClosed.bodyLines.some((b) => strip(b.raw).includes('─'.repeat(WIDTH)))).toBe(false);

    const vpClosed = stitcher.renderViewport({
      viewportRows: HEIGHT,
      wrapCols: WRAP_COLS,
      chromeMode: 'pinned',
    });
    expect(vpClosed.isAtLiveBottom).toBe(true);
    expect(vpClosed.remoteScrolledUp).toBe(false);
    expect(vpClosed.bottomChromeRows).toBe(6);
    expect(vpClosed.lines.some((l) => strip(l).includes('/swarm board'))).toBe(false);
    expect(vpClosed.lines.filter((l) => strip(l).includes('/swarm 可以的'))).toHaveLength(1);
    // Exactly 3 full-width dividers in the 6-row bottom chrome, zero duplicates in body
    expect(vpClosed.lines.filter((l) => /^─{100,}$/.test(strip(l).trim()))).toHaveLength(3);

    // Sub-check: short conversation with trailing blank padding keeps top content visible while popup is open
    const shortStitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const shortBody = [
      '  Welcome line 0',
      '  Welcome line 1',
      '  Welcome line 2',
      ...Array.from({ length: 47 }, () => ''),
    ];
    shortStitcher.ingestFrame({
      paneKey: 'local::%short-popup',
      width: WIDTH,
      height: HEIGHT,
      lines: [...shortBody, ...makeNormalBottom('')],
      cursorX: 2,
      cursorY: 51,
      alternateOn: true,
    });
    shortStitcher.ingestFrame({
      paneKey: 'local::%short-popup',
      width: WIDTH,
      height: HEIGHT,
      lines: [...shortBody.slice(0, 40), ...popup16],
      cursorX: 8,
      cursorY: 41,
      alternateOn: true,
    });
    const vpShortOpen = shortStitcher.renderViewport({ viewportRows: HEIGHT, chromeMode: 'pinned' });
    expect(vpShortOpen.isAtLiveBottom).toBe(true);
    expect(vpShortOpen.lines[0]).toContain('Welcome line 0');
  });

  it('Scenario B: keeps zero leaked composer rows and stays at live bottom when /swarm popup shifts body UP (d=-10) then DOWN (d=+10), including narrow split panes and parked cursors', () => {
    const WIDTH = 213;
    const HEIGHT = 56;
    const WRAP_COLS = 174;
    const FULL_DIV = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const SWARM_BAR =
      '  ● Swarm(Fix Map Canvas Vertical Gap & Sync to go2_mt3…)  Done · 119 posts · alt+s board · alt+x dismiss';
    const FOOTER =
      '\x1b[1m-- INSERT --\x1b[0m \x1b[90mesc to cancel\x1b[39m                                                            \x1b[2mGemini Neon · xhigh\x1b[0m';
    const strip = (s: string) => s.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '');

    const makeNormalBottom = (promptText: string) => [
      FULL_DIV,
      `\x1b[94m>\x1b[39m ${promptText}`,
      FULL_DIV,
      SWARM_BAR,
      FULL_DIV,
      FOOTER,
    ]; // 6 rows

    const popup16 = [
      FULL_DIV,
      '\x1b[94m>\x1b[39m /swarm\x1b[2m board\x1b[0m',
      FULL_DIV,
      '  ❯ /swarm            Start or manage an agent swarm',
      '    /swarm board      Open the swarm message board',
      '    /swarm status     Show swarm member status',
      '    /swarm add        Add a worker to the swarm',
      '    /swarm model      Switch a worker model',
      '    /swarm title      Set swarm title',
      '    /swarm kill       Kill a swarm worker',
      '    /swarm stop       Stop the active swarm',
      '    /swarm help       Show swarm help',
      FULL_DIV,
      SWARM_BAR,
      FULL_DIV,
      FOOTER,
    ]; // 16 rows

    const body50 = Array.from(
      { length: 50 },
      (_, i) => `  RA 循迹 output row ${String(i).padStart(2, '0')}: lidar map chunk #${i}`
    );

    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });

    // Frame 0: Live bottom (rows 0..49 = body50, rows 50..55 = 6-row bottomChrome)
    stitcher.ingestFrame({
      paneKey: 'local::%105-scenB',
      width: WIDTH,
      height: HEIGHT,
      lines: [...body50, ...makeNormalBottom('')],
      cursorX: 2,
      cursorY: 51,
      alternateOn: true,
    });
    const ids0 = stitcher.getSnapshot().bodyLines.map((b) => b.id);

    // Frame 1: Popup opens (16-row bottomChrome), Ink flex-column pushes body UP by d = -10 (showing body50[10..49]!)
    const rOpen = stitcher.ingestFrame({
      paneKey: 'local::%105-scenB',
      width: WIDTH,
      height: HEIGHT,
      lines: [...body50.slice(10, 50), ...popup16],
      cursorX: 8,
      cursorY: 41,
      alternateOn: true,
    });
    expect(rOpen.outcome).toBe('scrolled_down');
    expect(rOpen.shift).toBe(-10);
    expect(rOpen.appendedLines).toBe(0);
    expect(rOpen.remoteScrolledUp).toBe(false);
    expect(stitcher.getBodyLineCount()).toBe(50);
    expect(stitcher.getLinesBelowRemoteWindow()).toBe(0);
    expect(stitcher.isAtLiveBottom()).toBe(true);
    expect(stitcher.getSnapshot().bottomChrome).toHaveLength(16);
    expect(stitcher.getSnapshot().bodyLines.some((b) => strip(b.raw).includes('/swarm board'))).toBe(false);

    // Frame 2: User types `/swarm 可以的` -> popup closes (6-row bottomChrome), body shifts back DOWN by d = +10 (body50[0..49]!)
    const rClose = stitcher.ingestFrame({
      paneKey: 'local::%105-scenB',
      width: WIDTH,
      height: HEIGHT,
      lines: [...body50, ...makeNormalBottom('/swarm 可以的')],
      cursorX: 15,
      cursorY: 51,
      alternateOn: true,
    });
    expect(rClose.outcome).toBe('scrolled_up');
    expect(rClose.shift).toBe(10);
    expect(rClose.prependedLines).toBe(0);
    expect(rClose.remoteScrolledUp).toBe(false);
    expect(stitcher.getLinesBelowRemoteWindow()).toBe(0);
    expect(stitcher.isAtLiveBottom()).toBe(true);
    expect(stitcher.getBodyLineCount()).toBe(50);
    expect(stitcher.getSnapshot().bodyLines.map((b) => b.id)).toEqual(ids0);
    expect(stitcher.getSnapshot().bodyLines.some((b) => strip(b.raw).includes('/swarm board'))).toBe(false);

    const vp = stitcher.renderViewport({
      viewportRows: HEIGHT,
      wrapCols: WRAP_COLS,
      chromeMode: 'pinned',
    });
    expect(vp.isAtLiveBottom).toBe(true);
    expect(vp.remoteScrolledUp).toBe(false);
    expect(vp.bottomChromeRows).toBe(6);
    expect(vp.lines.some((l) => strip(l).includes('/swarm board'))).toBe(false);
    expect(vp.lines.filter((l) => strip(l).includes('/swarm 可以的'))).toHaveLength(1);
    expect(vp.lines.filter((l) => /^─{100,}$/.test(strip(l).trim()))).toHaveLength(3);

    // Also verify `/model` popup with `❯` marker when cursor is parked on popup item OR footer (NOT inside composer)
    const modelPopupFrame = [
      ...body50.slice(10, 50),
      FULL_DIV,
      '\x1b[94m>\x1b[39m /model',
      FULL_DIV,
      '  ❯ Gemini Neon       Default reasoning model',
      '    Gemini Flash      Fast lightweight model',
      '    Claude Sonnet     Anthropic Sonnet',
      '    GPT-5             OpenAI flagship',
      '    o4-mini           Fast reasoning',
      '    DeepSeek R1       Open weights',
      '    Qwen3 Coder       Code specialist',
      '    Llama 4           Meta open model',
      '    Mistral Large     Mistral model',
      FULL_DIV,
      SWARM_BAR,
      FULL_DIV,
      FOOTER,
    ];
    expect(detectAltScreenOverlayRegions(modelPopupFrame, 43, WIDTH).bottomChromeStart).toBe(40);
    expect(detectAltScreenOverlayRegions(modelPopupFrame, 55, WIDTH).bottomChromeStart).toBe(40);

    // Compact split pane (105x26): popup pushes body UP by d=-11 (> minLen-2 = 7) then DOWN by d=+11
    const smallW = 105;
    const smallH = 26;
    const sDiv = '─'.repeat(smallW);
    const smallBody20 = Array.from({ length: 20 }, (_, i) => `Split line ${String(i).padStart(2, '0')}: payload`);
    const smallNormalBottom = [sDiv, '> ', sDiv, '  ● Swarm(demo) Done', sDiv, '-- INSERT --']; // 6 rows -> 20 body rows
    const smallPopupBottom = [
      sDiv,
      '> /swarm board',
      sDiv,
      ...Array.from({ length: 10 }, (_, k) => `  /swarm cmd-${k}   desc ${k}`),
      sDiv,
      '  ● Swarm(demo) Done',
      sDiv,
      '-- INSERT --',
    ]; // 17 rows -> 9 body rows
    const smallStitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    smallStitcher.ingestFrame({
      paneKey: 'local::%small-split',
      width: smallW,
      height: smallH,
      lines: [...smallBody20, ...smallNormalBottom],
      cursorX: 2,
      cursorY: 21,
      alternateOn: true,
    });
    const rSmallOpen = smallStitcher.ingestFrame({
      paneKey: 'local::%small-split',
      width: smallW,
      height: smallH,
      lines: [...smallBody20.slice(11, 20), ...smallPopupBottom],
      cursorX: 8,
      cursorY: 10,
      alternateOn: true,
    });
    expect(rSmallOpen.outcome).toBe('scrolled_down');
    expect(rSmallOpen.shift).toBe(-11);
    expect(smallStitcher.getBodyLineCount()).toBe(20);
    expect(smallStitcher.isAtLiveBottom()).toBe(true);

    const rSmallClose = smallStitcher.ingestFrame({
      paneKey: 'local::%small-split',
      width: smallW,
      height: smallH,
      lines: [...smallBody20, sDiv, '> /swarm 可以的', sDiv, '  ● Swarm(demo) Done', sDiv, '-- INSERT --'],
      cursorX: 15,
      cursorY: 21,
      alternateOn: true,
    });
    expect(rSmallClose.outcome).toBe('scrolled_up');
    expect(rSmallClose.shift).toBe(11);
    expect(smallStitcher.getBodyLineCount()).toBe(20);
    expect(smallStitcher.isAtLiveBottom()).toBe(true);
    expect(smallStitcher.getSnapshot().bodyLines.some((b) => b.raw.includes('/swarm board'))).toBe(false);
  });

  it('Scenario C: handles multi-line composer growing 1 -> 5 lines (including embedded `> quote`) and shrinking back to 1 line with zero leaks in both cover and shift modes', () => {
    const WIDTH = 160;
    const HEIGHT = 36;
    const DIV = '─'.repeat(WIDTH);
    const FOOTER = '-- INSERT --   ? for shortcuts';
    const baseBody = Array.from({ length: 30 }, (_, i) => `Body line ${String(i).padStart(2, '0')}: multi-line composer check`);

    const makeMultiBottom = (draftLines: string[]) => [
      DIV,
      ...draftLines,
      DIV,
      '  ● Swarm(demo) Done · 4 posts',
      DIV,
      FOOTER,
    ];

    const drafts: string[][] = [
      ['> line 1'],
      ['> line 1', '  line 2'],
      ['> line 1', '  line 2', '  > quoted line inside paste'],
      ['> line 1', '  line 2', '  > quoted line inside paste', '  line 4'],
      ['> line 1', '  line 2', '  > quoted line inside paste', '  line 4', '  line 5'],
      ['> line 1', '  line 2', '  > quoted line inside paste'],
      ['> final single line'],
    ];

    // Mode 1: Composer growth covers bottom body rows without shifting
    const coverStitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    for (const draft of drafts) {
      const bottom = makeMultiBottom(draft);
      const visBodyCount = HEIGHT - bottom.length;
      const cursorY = visBodyCount + draft.length; // cursor on last draft line inside box
      coverStitcher.ingestFrame({
        paneKey: 'local::%multiline-cover',
        width: WIDTH,
        height: HEIGHT,
        lines: [...baseBody.slice(0, visBodyCount), ...bottom],
        cursorX: 10,
        cursorY,
        alternateOn: true,
      });
      expect(coverStitcher.getSnapshot().bottomChrome).toHaveLength(bottom.length);
      expect(coverStitcher.getBodyLineCount()).toBe(30);
      expect(coverStitcher.getLinesBelowRemoteWindow()).toBe(0);
      expect(coverStitcher.isAtLiveBottom()).toBe(true);
      expect(coverStitcher.getSnapshot().bodyLines.some((b) => b.raw.includes('quoted line inside paste'))).toBe(false);
    }

    // Mode 2: Composer growth pushes body UP then shrinks pushing body DOWN
    const shiftStitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    for (const draft of drafts) {
      const bottom = makeMultiBottom(draft);
      const visBodyCount = HEIGHT - bottom.length;
      const start = baseBody.length - visBodyCount;
      const cursorY = visBodyCount + draft.length;
      shiftStitcher.ingestFrame({
        paneKey: 'local::%multiline-shift',
        width: WIDTH,
        height: HEIGHT,
        lines: [...baseBody.slice(start, baseBody.length), ...bottom],
        cursorX: 10,
        cursorY,
        alternateOn: true,
      });
      expect(shiftStitcher.getSnapshot().bottomChrome).toHaveLength(bottom.length);
      expect(shiftStitcher.getBodyLineCount()).toBe(30);
      expect(shiftStitcher.getLinesBelowRemoteWindow()).toBe(0);
      expect(shiftStitcher.isAtLiveBottom()).toBe(true);
      expect(shiftStitcher.getSnapshot().bodyLines.some((b) => b.raw.includes('quoted line inside paste'))).toBe(false);
    }
  });

  it('Scenario D: preserves scroll history and accurate scrolled-up depth when a scrolled-up pane opens and closes /swarm popup', () => {
    const WIDTH = 213;
    const HEIGHT = 56;
    const FULL_DIV = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const STICKY_PROMPT = '\x1b[1m\x1b[34m> Turn 1: 排查 WebGL 点云渲染与滚动历史\x1b[0m';
    const SWARM_BAR = '  ● Swarm(WebGL Map)  Done · 119 posts · alt+s board · alt+x dismiss';
    const FOOTER = '\x1b[1m-- INSERT --\x1b[0m \x1b[90mesc to cancel\x1b[39m';
    const strip = (s: string) => s.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '');

    const normalBottom = [FULL_DIV, '\x1b[94m>\x1b[39m ', FULL_DIV, SWARM_BAR, FULL_DIV, FOOTER]; // 6 rows
    const closedBottom = [FULL_DIV, '\x1b[94m>\x1b[39m /swarm 可以的', FULL_DIV, SWARM_BAR, FULL_DIV, FOOTER];
    const popup16 = [
      FULL_DIV,
      '\x1b[94m>\x1b[39m /swarm\x1b[2m board\x1b[0m',
      FULL_DIV,
      '  ❯ /swarm            Start or manage an agent swarm',
      '    /swarm board      Open the swarm message board',
      '    /swarm status     Show swarm member status',
      '    /swarm add        Add a worker to the swarm',
      '    /swarm model      Switch a worker model',
      '    /swarm title      Set swarm title',
      '    /swarm kill       Kill a swarm worker',
      '    /swarm stop       Stop the active swarm',
      '    /swarm help       Show swarm help',
      FULL_DIV,
      SWARM_BAR,
      FULL_DIV,
      FOOTER,
    ]; // 16 rows

    const makeBadge = (n: number) =>
      `${' '.repeat(WIDTH - 24)}\x1b[94m↓\x1b[90m ${n} lines · 2 turns\x1b[39m`;
    const fullHistory = Array.from(
      { length: 90 },
      (_, i) => `  Scrolled history row ${String(i).padStart(2, '0')}: point cloud pipeline #${i}`
    );

    // Run both cover (d=0) and shift (d=-10 / d=+10) while scrolled up 20 lines from live bottom
    for (const mode of ['cover', 'shift'] as const) {
      const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
      // Frame 0: live bottom (rows 40..89, 50 lines)
      stitcher.ingestFrame({
        paneKey: `local::%scrolled-popup-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [...fullHistory.slice(40, 90), ...normalBottom],
        cursorX: 2,
        cursorY: 51,
        alternateOn: true,
      });
      // Scroll UP to start=20 (47 visible body rows 20..66 + 2 sticky + 1 badge + 6 bottom = 56)
      stitcher.ingestFrame({
        paneKey: `local::%scrolled-popup-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [STICKY_PROMPT, FULL_DIV, ...fullHistory.slice(30, 77), makeBadge(13), ...normalBottom],
        cursorX: 2,
        cursorY: 51,
        alternateOn: true,
      });
      stitcher.ingestFrame({
        paneKey: `local::%scrolled-popup-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [STICKY_PROMPT, FULL_DIV, ...fullHistory.slice(20, 67), makeBadge(23), ...normalBottom],
        cursorX: 2,
        cursorY: 51,
        alternateOn: true,
      });
      expect(stitcher.getBodyLineCount()).toBe(70); // 20..89
      expect(stitcher.getLinesBelowRemoteWindow()).toBe(23);
      expect(stitcher.isRemoteScrolledUp()).toBe(true);

      // Open 16-row /swarm popup while scrolled up (37 visible body rows + 2 sticky + 1 badge + 16 bottom = 56)
      const popupBodySlice =
        mode === 'cover' ? fullHistory.slice(20, 57) : fullHistory.slice(30, 67);
      stitcher.ingestFrame({
        paneKey: `local::%scrolled-popup-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [STICKY_PROMPT, FULL_DIV, ...popupBodySlice, makeBadge(23), ...popup16],
        cursorX: 8,
        cursorY: 41,
        alternateOn: true,
      });
      expect(stitcher.getBodyLineCount()).toBe(70);
      expect(stitcher.getLinesBelowRemoteWindow()).toBe(23);
      expect(stitcher.isRemoteScrolledUp()).toBe(true);
      expect(stitcher.getSnapshot().bottomChrome).toHaveLength(16);
      expect(stitcher.getSnapshot().bodyLines.some((b) => strip(b.raw).includes('/swarm board'))).toBe(false);

      // Close /swarm popup while still scrolled up -> back to 47 visible body rows (20..66)
      stitcher.ingestFrame({
        paneKey: `local::%scrolled-popup-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [STICKY_PROMPT, FULL_DIV, ...fullHistory.slice(20, 67), makeBadge(23), ...closedBottom],
        cursorX: 15,
        cursorY: 51,
        alternateOn: true,
      });
      const snap = stitcher.getSnapshot();
      expect(snap.bottomChrome).toHaveLength(6);
      expect(snap.bodyLines).toHaveLength(70); // exact contiguous 20..89 intact!
      expect(snap.bodyLines[0].raw).toContain('row 20:');
      expect(snap.bodyLines[69].raw).toContain('row 89:');
      expect(snap.bodyLines.some((b) => strip(b.raw).includes('/swarm board'))).toBe(false);
      expect(stitcher.getLinesBelowRemoteWindow()).toBe(23);
      expect(stitcher.isRemoteScrolledUp()).toBe(true);
    }
  });

  it('Negative guard: never misclassifies ordinary in-body `> user prompt` lines mid-screen as bottom composer chrome', () => {
    const WIDTH = 213;
    const HEIGHT = 56;
    const FULL_DIV = '─'.repeat(WIDTH);
    const TURN_DIV = '─'.repeat(60);

    // Case 1: 213x56 desktop screen with mid-screen in-body `> user prompt` at row 28 + live 6-row composer at rows 50..55
    const linesWithComposer: string[] = [];
    for (let i = 0; i < 50; i++) {
      if (i === 27) linesWithComposer.push(TURN_DIV);
      else if (i === 28) linesWithComposer.push('> /swarm 可以的开始实现');
      else if (i === 29) linesWithComposer.push(TURN_DIV); // even if another 60-col turn divider sits below!
      else linesWithComposer.push(`  Transcript line ${String(i).padStart(2, '0')}: analysis output`);
    }
    linesWithComposer.push(
      FULL_DIV,
      '> ',
      FULL_DIV,
      '  ● Swarm(demo) Done · 5 posts',
      FULL_DIV,
      '-- INSERT --   ? for shortcuts'
    );
    expect(linesWithComposer).toHaveLength(HEIGHT);
    const rWithComposer = detectAltScreenOverlayRegions(linesWithComposer, 51, WIDTH);
    expect(rWithComposer.bottomChromeStart).toBe(50);
    expect(rWithComposer.bodyEndExclusive).toBe(50);

    // Case 2: 213x56 screen with mid-screen in-body `> user prompt` (row 28) and NO bottom composer (footer-only at row 55)
    const linesFooterOnly: string[] = [];
    for (let i = 0; i < 55; i++) {
      if (i === 27) linesFooterOnly.push(TURN_DIV);
      else if (i === 28) linesFooterOnly.push('> ordinary mid-screen user prompt');
      else if (i === 29) linesFooterOnly.push(TURN_DIV);
      else linesFooterOnly.push(`  Assistant prose line ${String(i).padStart(2, '0')}`);
    }
    linesFooterOnly.push('-- NORMAL --   ? for shortcuts');
    expect(linesFooterOnly).toHaveLength(HEIGHT);
    const rFooterOnly = detectAltScreenOverlayRegions(linesFooterOnly, 55, WIDTH);
    expect(rFooterOnly.bottomChromeStart).toBe(55);

    // Case 3: Narrow 80x56 screen where a mid-screen quoted block (rows 27..29) is enclosed by 60-col dividers
    // followed by 25 lines of assistant prose + footer at row 55 (NO popup, cursor at row 55) -> MUST NOT swallow rows 27..54!
    const lines80: string[] = [];
    for (let i = 0; i < 55; i++) {
      if (i === 27 || i === 29) lines80.push('─'.repeat(60));
      else if (i === 28) lines80.push('> Tell me a joke about distributed systems');
      else lines80.push(`  Assistant prose paragraph line ${String(i).padStart(2, '0')}`);
    }
    lines80.push('-- NORMAL --   ? for shortcuts');
    const r80 = detectAltScreenOverlayRegions(lines80, 55, 80);
    expect(r80.bottomChromeStart).toBe(55);

    // Case 4: Full-width in-body `> /swarm help` turn directly above an empty live composer (`> `) on 80-col pane
    // MUST pick the live composer [51..53] (cursorY=52), NOT swallow the in-body turn [49..51]!
    const linesAdjacentTurn: string[] = Array.from({ length: 49 }, (_, i) => `Body row ${i}`);
    linesAdjacentTurn.push(
      '─'.repeat(80), // row 49: turn divider
      '> /swarm help', // row 50: in-body user prompt
      '─'.repeat(80), // row 51: live composer top divider
      '> ',           // row 52: live composer (cursorY = 52!)
      '─'.repeat(80), // row 53: live composer bottom divider
      '-- INSERT --   ? for shortcuts' // row 54
    );
    const rAdj = detectAltScreenOverlayRegions(linesAdjacentTurn, 52, 80);
    expect(rAdj.bottomChromeStart).toBe(51);
  });

  it('collapses tall desktop blank vertical layout spacers in mobile inline mode while keeping desktop pinned mode and 1-2 blank-line paragraph spacing intact', () => {
    const WIDTH = 213;
    const HEIGHT = 56;
    const DIV = '─'.repeat(WIDTH);

    // Reproduce 213x56 agy pane: 10 conversation lines at top, 39 blank layout spacer rows,
    // followed by '⡇ Reading file...' + '└ Tip: ...' + composer box at rows 49..55.
    const lines: string[] = [
      '\x1b[1m\x1b[34m> Check Colab L4 GPU host config\x1b[0m',
      '', // 1-line normal paragraph break (must stay!)
      'Inspecting holomotion workspace files:',
      '',
      '', // 2-line normal section break (must stay!)
      '  ✓ Checked GPU memory: NVIDIA L4 24GB',
      '  ✓ Read configs/train_l4.yaml',
    ];
    while (lines.length < 49) {
      lines.push('');
    }
    lines.push(
      '\x1b[36m⡇\x1b[0m Reading file...',
      '\x1b[90m└ Tip: Use /settings to configure your environment.\x1b[0m',
      DIV,
      '> ',
      DIV,
      `esc to cancel${' '.repeat(180)}Gemini Neon · xhigh`,
      ''
    );
    expect(lines).toHaveLength(HEIGHT);

    const stitcher = new AltScrollStitcher();
    stitcher.ingestFrame({
      paneKey: 'hongjun::%12',
      width: WIDTH,
      height: HEIGHT,
      lines: lines.slice(0, 55),
      cursorX: 2,
      cursorY: 52,
      cursorVisible: true,
      alternateOn: true,
    });

    // 1. Mobile inline mode (49 cols, 33 visible rows, overscanRows=10):
    // Giant 42-row blank spacer collapses to 1 separator row so ALL conversation lines + Reading file... + composer fit cleanly!
    const mobileVp = stitcher.renderViewport({
      viewportRows: 33,
      wrapCols: 49,
      chromeMode: 'inline',
      overscanRows: 10,
    });
    const visibleMobile = mobileVp.lines.slice(10, 10 + 33);
    expect(visibleMobile.some((l) => l.includes('Check Colab L4 GPU host config'))).toBe(true);
    expect(visibleMobile.some((l) => l.includes('Checked GPU memory'))).toBe(true);
    expect(visibleMobile.some((l) => l.includes('Reading file...'))).toBe(true);
    expect(visibleMobile.some((l) => l.includes('esc to cancel'))).toBe(true);
    // Normal 1-row and 2-row paragraph spacing between conversation lines stays preserved
    const firstIdx = visibleMobile.findIndex((l) => l.includes('Check Colab L4 GPU host config'));
    const inspectIdx = visibleMobile.findIndex((l) => l.includes('Inspecting holomotion'));
    const gpuIdx = visibleMobile.findIndex((l) => l.includes('Checked GPU memory'));
    expect(inspectIdx - firstIdx).toBe(2); // 1 blank line preserved
    expect(gpuIdx - inspectIdx).toBe(3); // 2 blank lines preserved
    // Leading visible rows have ZERO giant blank void
    expect(firstIdx).toBe(0);
    // Cursor maps accurately onto the '> ' row inside the visible window
    expect(mobileVp.cursorInViewport).toBe(true);
    expect(mobileVp.lines[mobileVp.cursorViewportRow]).toContain('>');
    expect(mobileVp.visualRowMap[mobileVp.cursorViewportRow].logicalLine).toBe(52);
    // Logical line mapping for 'Reading file...' stays exact (row 49)
    const readingIdx = mobileVp.lines.findIndex((l) => l.includes('Reading file...'));
    expect(mobileVp.visualRowMap[readingIdx].logicalLine).toBe(49);

    // 2. Desktop pinned mode (213 cols, 55 rows): 100% untouched (original 51 body rows preserved!)
    const desktopVp = stitcher.renderViewport({
      viewportRows: 55,
      wrapCols: null,
      chromeMode: 'pinned',
    });
    expect(desktopVp.effectiveChromeMode).toBe('pinned');
    expect(desktopVp.lines).toHaveLength(55);
    expect(desktopVp.lines[0]).toContain('Check Colab L4 GPU host config');
    expect(desktopVp.lines[49]).toContain('Reading file...');

    // 3. Fresh /clear session with 49 leading blank rows above 'Reading file...':
    // Leading blank spacer collapses in scrollableUnits, and bottomChrome docks flush at
    // the bottom of the 33-row visible window with zero blank void underneath!
    const freshLines: string[] = Array.from({ length: 49 }, () => '');
    freshLines.push(
      '⡇ Reading file...',
      '└ Tip: Use /settings to configure your environment.',
      DIV,
      '> ',
      DIV,
      'esc to cancel'
    );
    const freshStitcher = new AltScrollStitcher();
    freshStitcher.ingestFrame({
      paneKey: 'hongjun::%99',
      width: WIDTH,
      height: 55,
      lines: freshLines,
      cursorX: 2,
      cursorY: 52,
      cursorVisible: true,
      alternateOn: true,
    });
    const freshMobileVp = freshStitcher.renderViewport({
      viewportRows: 33,
      wrapCols: 49,
      chromeMode: 'inline',
      overscanRows: 10,
    });
    const visibleFresh = freshMobileVp.lines.slice(10, 10 + 33);
    expect(visibleFresh).toHaveLength(33);
    expect(visibleFresh[32]).toContain('esc to cancel');
    const freshReadingIdx = visibleFresh.findIndex((l) => l.includes('Reading file...'));
    expect(freshReadingIdx).toBeGreaterThan(0);
    expect(freshMobileVp.cursorInViewport).toBe(true);
    expect(freshMobileVp.lines[freshMobileVp.cursorViewportRow]).toContain('>');
    expect(freshMobileVp.visualRowMap[freshMobileVp.cursorViewportRow].logicalLine).toBe(52);
    expect(freshMobileVp.maxTopVisualRow).toBe(0);

    // 4. Non-composer alt-screen app (bottomUnits.length === 0, e.g. vim/custom TUI): untouched!
    const vimLines: string[] = [
      'line 1',
      '',
      '',
      '',
      '',
      '',
      'line 7',
      '~',
      '~',
      '~',
    ];
    const vimStitcher = new AltScrollStitcher();
    vimStitcher.ingestFrame({
      paneKey: 'local::%vim',
      width: 80,
      height: 10,
      lines: vimLines,
      cursorX: 0,
      cursorY: 0,
      cursorVisible: true,
      alternateOn: true,
    });
    const vimVp = vimStitcher.renderViewport({
      viewportRows: 10,
      wrapCols: 49,
      chromeMode: 'inline',
    });
    expect(vimVp.lines).toHaveLength(10);
    expect(vimVp.lines[6]).toBe('line 7');
  });

  it('bottom-docks bottomChrome on underfilled mobile inline viewports (106x18 short split pane) with zero trailing blank void and seamless upward history stitching', () => {
    const W = 106;
    const H = 18;
    const DIV = '─'.repeat(W);
    const makeBottom = () => [
      DIV,
      '> ',
      DIV,
      '  ● Swarm(Mobile layout polish)  Running · 4 agents · alt+s board',
      DIV,
      `-- INSERT --   ? for shortcuts${' '.repeat(W - 49)}Gemini Neon · xhigh`,
    ];

    // 18-row split pane: 12 body rows + 6 bottomChrome rows (rows 12..17, cursor at row 13 col 2)
    const initialBody: string[] = [
      '  ● Ran verification on sidebar tab switcher',
      '    • clientHeight === scrollHeight (24px === 24px)',
      '    • overflow-y: hidden + .no-scrollbar verified',
      '',
      '  ● Next: inspect short split pane underfill on mobile',
      '    • host:7.4 is 106x18 alt-screen',
      '    • mobile viewport is 35 visible rows at 12px',
      '    • bottomChrome must dock flush at visible row 34',
      '    • zero blank void below Gemini Neon · xhigh',
      '',
      '  Ready for review.',
      '',
    ];
    expect(initialBody).toHaveLength(12);
    const initialFrame = [...initialBody, ...makeBottom()];
    expect(initialFrame).toHaveLength(H);

    const stitcher = new AltScrollStitcher();
    stitcher.ingestFrame({
      paneKey: 'host::%74',
      width: W,
      height: H,
      lines: initialFrame,
      cursorX: 2,
      cursorY: 13,
      cursorVisible: true,
      alternateOn: true,
    });

    // Render into a 35-row mobile inline viewport with overscanRows=10 (term.rows = 55)
    const vp = stitcher.renderViewport({
      viewportRows: 35,
      wrapCols: 50,
      chromeMode: 'inline',
      overscanRows: 10,
    });

    expect(vp.effectiveChromeMode).toBe('inline');
    expect(vp.lines).toHaveLength(55); // 10 top overscan + 35 visible + 10 bottom overscan
    const visible = vp.lines.slice(10, 10 + 35);
    expect(visible).toHaveLength(35);

    // Body starts cleanly at visible row 0
    expect(visible[0]).toContain('Ran verification on sidebar tab switcher');

    // Bottom status bar wraps cleanly onto visible rows 33..34 ('-- INSERT --' then 'Gemini Neon · xhigh'),
    // flush at visible row 34 with 0 trailing blank rows below it!
    expect(visible[33]).toContain('-- INSERT --');
    expect(visible[34]).toContain('Gemini Neon · xhigh');

    // Cursor sits inside the bottom-docked '> ' composer row with exact logicalLine mapping
    expect(vp.cursorInViewport).toBe(true);
    expect(vp.cursorVisible).toBe(true);
    expect(vp.cursorViewportRow).toBeGreaterThanOrEqual(10);
    expect(vp.cursorViewportRow).toBeLessThan(10 + 35);
    expect(vp.lines[vp.cursorViewportRow]).toContain('>');
    expect(vp.visualRowMap[vp.cursorViewportRow].logicalLine).toBe(13);

    // Scroll metadata stays unpadded so upward swipe immediately triggers remote wheel-UP
    expect(vp.maxTopVisualRow).toBe(0);
    expect(vp.edgePrefetch.rowsAboveViewport).toBe(0);
    expect(vp.edgePrefetch.rowsBelowViewport).toBe(0);

    // Same bottom-docking holds when overscanRows === 0
    const vpNoOverscan = stitcher.renderViewport({
      viewportRows: 35,
      wrapCols: 50,
      chromeMode: 'inline',
      overscanRows: 0,
    });
    expect(vpNoOverscan.lines).toHaveLength(35);
    expect(vpNoOverscan.lines[0]).toContain('Ran verification on sidebar tab switcher');
    expect(vpNoOverscan.lines[33]).toContain('-- INSERT --');
    expect(vpNoOverscan.lines[34]).toContain('Gemini Neon · xhigh');
    expect(vpNoOverscan.cursorInViewport).toBe(true);
    expect(vpNoOverscan.lines[vpNoOverscan.cursorViewportRow]).toContain('>');

    // Now simulate scrolling UP to stitch 25 older history lines in chunks (5 rows per step × 5 steps),
    // verifying bottomChrome stays anchored cleanly as padCount shrinks down to 0
    const olderHistory = Array.from(
      { length: 25 },
      (_, i) => `  history-line-${String(i + 1).padStart(2, '0')}: prior context detail`
    );
    const fullHistory = [...olderHistory, ...initialBody];
    // Slide remote 12-row body window upward from start=25 to start=0 in 5-row steps
    for (let start = 20; start >= 0; start -= 5) {
      const windowBody = fullHistory.slice(start, start + 12);
      const res = stitcher.ingestFrame({
        paneKey: 'host::%74',
        width: W,
        height: H,
        lines: [...windowBody, ...makeBottom()],
        cursorX: 2,
        cursorY: 13,
        cursorVisible: true,
        alternateOn: true,
      });
      expect(res.outcome).toBe('scrolled_up');
    }

    // Slide smoothly back down to live bottom (preserving all 25 stitched older history lines)
    for (let start = 5; start <= 25; start += 5) {
      const windowBody = fullHistory.slice(start, start + 12);
      const res = stitcher.ingestFrame({
        paneKey: 'host::%74',
        width: W,
        height: H,
        lines: [...windowBody, ...makeBottom()],
        cursorX: 2,
        cursorY: 13,
        cursorVisible: true,
        alternateOn: true,
      });
      expect(res.outcome).toBe('scrolled_down');
    }

    // After stitching 25 older lines, totalScrollableRows > 35 (padCount drops to 0)
    // and bottomChrome remains flush at visible rows 33..34 with zero jump!
    const vpAfterHistory = stitcher.renderViewport({
      viewportRows: 35,
      wrapCols: 50,
      chromeMode: 'inline',
      overscanRows: 10,
    });
    expect(vpAfterHistory.totalScrollableRows).toBeGreaterThan(35);
    expect(vpAfterHistory.maxTopVisualRow).toBeGreaterThan(0);
    const visibleAfter = vpAfterHistory.lines.slice(10, 10 + 35);
    expect(visibleAfter[33]).toContain('-- INSERT --');
    expect(visibleAfter[34]).toContain('Gemini Neon · xhigh');
    expect(vpAfterHistory.cursorInViewport).toBe(true);
    expect(vpAfterHistory.lines[vpAfterHistory.cursorViewportRow]).toContain('>');
  });

  it('leaves zero residual /usage modal lines after Esc across 108x28 (%13 layout), 213x56, scrolled /usage, and /model /help /agents /mcp / alt+s Swarm modals', () => {
    const RESIDUE_RE =
      /GEMINI MODELS|CLAUDE AND GPT MODELS|Weekly Limit Remaining|Five Hour Limit Remaining|Models & Quota|Switch Model|Create New Agents|MCP Servers|Swarm Board Overlay|esc Close|esc Go Back/;

    const makeNormalBottom = (W: number, promptText = '') => {
      const DIV = '─'.repeat(W);
      return [
        DIV,
        promptText ? `> ${promptText}` : '>',
        DIV,
        '  ● Swarm(Fix outdoor SLAM tilt drift (todo2))  Done · 24 posts · alt+s board · alt+x dismiss',
        DIV,
        `? for shortcuts${' '.repeat(Math.max(2, W - 34))}Gemini Neon · xhigh`,
      ];
    };

    const quotaPanelLines = [
      '└ Models & Quota',
      '',
      '  Account: user@example.com',
      '',
      'GEMINI MODELS',
      '  Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini',
      '  Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)',
      '',
      '  Weekly Limit Remaining',
      '    [██████████████████████████████████████░░░░░░░░░░░░] 77.62%',
      '    Refreshes in 2d 0h 7m',
      '',
      '  Five Hour Limit Remaining',
      '    [██████████████████████████████████████████████░░░░] 94.77%',
      '    Refreshes in 4h 14m',
      '',
      '',
      'CLAUDE AND GPT MODELS',
      '  Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
      '',
      '  Weekly Limit Remaining',
      '    [░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░] 0.00%',
      '    Refreshes in 1d 14h 37m',
      '',
      '  Five Hour Limit Remaining',
      '    Disabled: You have hit your weekly limit, the 5-hour limit does not currently apply.',
      '',
      'PLAN  Google AI Ultra',
      '  You are subscribed to the best Google AI plan.',
      '',
      '  │Within each group, models share a weekly limit and a 5-hour limit.',
      '  │consumed proportionally to the cost of the tokens.',
      '  │longer with shorter tasks.',
      '  │limit smooths out aggregate demand.',
      '  │across all users.',
      '  │tier.',
      '',
      '  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close',
      '                                                                                         Gemini Neon · xhigh',
    ];

    const expectZeroResidue = (
      stitcher: AltScrollStitcher,
      expectedNormalLines: string[],
      viewportOpts: { viewportRows: number; chromeMode?: 'pinned' | 'inline'; wrapCols?: number | null; overscanRows?: number }
    ) => {
      const snap = stitcher.getSnapshot();
      expect(snap.topChrome.some((l) => RESIDUE_RE.test(l))).toBe(false);
      expect(snap.bodyLines.some((b) => RESIDUE_RE.test(b.raw))).toBe(false);
      expect(snap.bottomChrome.some((l) => RESIDUE_RE.test(l))).toBe(false);
      const vp = stitcher.renderViewport(viewportOpts);
      expect(vp.isAtLiveBottom).toBe(true);
      expect(vp.remoteScrolledUp).toBe(false);
      expect(vp.lines.some((l) => RESIDUE_RE.test(l))).toBe(false);
      if (
        viewportOpts.chromeMode !== 'inline' &&
        !viewportOpts.wrapCols &&
        viewportOpts.viewportRows === expectedNormalLines.length
      ) {
        expect(vp.lines).toEqual(expectedNormalLines);
      }
    };

    // Case 1: Real 213x56 desktop agy /usage -> Esc (previously leaked all 42 rows of /usage at tail of body!)
    {
      const W = 213;
      const H = 56;
      const DIV = '─'.repeat(W);
      const body50 = Array.from({ length: 50 }, (_, i) => `  • transcript row ${String(i).padStart(2, '0')}: SLAM check`);
      const normal = [...body50, ...makeNormalBottom(W)];
      const usage56 = [...body50.slice(36), DIV, '>', DIV, ...quotaPanelLines];
      expect(usage56).toHaveLength(H);
      expect(detectAltScreenOverlayRegions(usage56, 45, W).bottomChromeStart).toBe(14);

      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%13-56', width: W, height: H, lines: normal, cursorX: 2, cursorY: 51, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%13-56', width: W, height: H, lines: usage56, cursorX: 48, cursorY: 45, cursorVisible: false, alternateOn: true });
      const vpOpen = s.renderViewport({ viewportRows: H, chromeMode: 'pinned' });
      expect(vpOpen.lines.some((l) => l.includes('GEMINI MODELS'))).toBe(true);
      expect(vpOpen.lines.some((l) => l.includes('CLAUDE AND GPT MODELS'))).toBe(true);

      s.ingestFrame({ paneKey: 'local::%13-56', width: W, height: H, lines: normal, cursorX: 2, cursorY: 51, alternateOn: true });
      expectZeroResidue(s, normal, { viewportRows: H, chromeMode: 'pinned' });
    }

    // Case 2: Exact %13 108x28 geometry — normal (with Helium banner + Swarm bar) -> /usage autocomplete ->
    // /usage modal (only 2 body rows above composer!) -> scroll inside /usage -> Esc
    {
      const W = 108;
      const H = 28;
      const DIV = '─'.repeat(W);
      const body22 = [
        ...Array.from({ length: 17 }, (_, i) => `  • %13 transcript row ${String(i).padStart(2, '0')}: bundle verified`),
        '',
        '',
        ' ┃ Introducing Gemini Helium',
        ' ┃ The next evolution of Gemini models for efficient, fast tasks.',
        ' ┃ esc to dismiss',
      ];
      const normal = [...body22, ...makeNormalBottom(W)];
      const autocomplete = [
        ...body22.slice(2),
        DIV,
        '> /usage',
        DIV,
        '> /usage  View model quota usage',
        '',
        '  ↑/↓ Navigate · enter Select · tab Complete',
        '-- INSERT -- esc to cancel                                                               Gemini Neon · xhigh',
      ];
      const usage28Open = [
        ' ┃ esc to dismiss',
        '',
        DIV,
        '>',
        DIV,
        ...quotaPanelLines.slice(0, 19),
        '  (1–15 of 32 lines)',
        '',
        '  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close',
        '                                                                                         Gemini Neon · xhigh',
      ];
      const usage28Scrolled = [
        ' ┃ esc to dismiss',
        '',
        DIV,
        '>',
        DIV,
        ...quotaPanelLines.slice(0, 4),
        ...quotaPanelLines.slice(8, 23),
        '  (5–19 of 32 lines)',
        '',
        '  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close',
        '                                                                                         Gemini Neon · xhigh',
      ];
      expect(usage28Open).toHaveLength(H);
      expect(detectAltScreenOverlayRegions(usage28Open, 27, W).bottomChromeStart).toBe(2);

      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%13', width: W, height: H, lines: normal, cursorX: 2, cursorY: 23, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%13', width: W, height: H, lines: autocomplete, cursorX: 8, cursorY: 21, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%13', width: W, height: H, lines: usage28Open, cursorX: 90, cursorY: 27, cursorVisible: false, alternateOn: true });
      expect(s.renderViewport({ viewportRows: H, chromeMode: 'pinned' }).lines.some((l) => l.includes('GEMINI MODELS'))).toBe(true);
      s.ingestFrame({ paneKey: 'local::%13', width: W, height: H, lines: usage28Scrolled, cursorX: 90, cursorY: 27, cursorVisible: false, alternateOn: true });
      expect(s.renderViewport({ viewportRows: H, chromeMode: 'pinned' }).lines.some((l) => l.includes('0.00%'))).toBe(true);

      s.ingestFrame({ paneKey: 'local::%13', width: W, height: H, lines: normal, cursorX: 2, cursorY: 23, alternateOn: true });
      expectZeroResidue(s, normal, { viewportRows: H, chromeMode: 'pinned' });
      // Also verify mobile inline + overscan viewport renders cleanly with zero residue
      expectZeroResidue(s, normal, { viewportRows: 33, wrapCols: 49, chromeMode: 'inline', overscanRows: 10 });
    }

    // Case 3: Tall cached history (80 lines) + 108x28 /model (with Esc appending `Exited /model command`) &
    // alt+s Swarm board opened while draft text is in composer -> Esc preserves all history with zero residue
    {
      const W = 108;
      const H = 28;
      const DIV = '─'.repeat(W);
      const fullHist = Array.from({ length: 80 }, (_, i) => `  history line ${String(i).padStart(2, '0')}: SLAM log`);
      const s = new AltScrollStitcher();
      for (const st of [0, 8, 16, 24, 32, 40, 48, 56, 58]) {
        s.ingestFrame({
          paneKey: 'local::%13-hist',
          width: W,
          height: H,
          lines: [...fullHist.slice(st, st + 22), ...makeNormalBottom(W)],
          cursorX: 2,
          cursorY: 23,
          alternateOn: true,
        });
      }
      expect(s.getBodyLineCount()).toBe(80);

      // Open /model on 108x28 (composer pushed to row 2, 2 body rows visible)
      const model28 = [
        fullHist[78],
        fullHist[79],
        DIV,
        '>',
        DIV,
        'Switch Model',
        '',
        '  Search:',
        '          ────────────────────',
        '',
        '> Gemini Neon       (current)',
        '  Gemini Carbon',
        '  Gemini Helium',
        '  Gemini Hydrogen',
        '  Orchestrator',
        '  Claude Opus 5.5',
        '  Claude Sonnet 5.5',
        '',
        '  Effort  ◂  ●━━━━●━━━━●━━━━◉  ▸',
        '             low  med  high xhigh',
        '',
        '',
        'Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back',
        '',
        '                                                                                         Gemini Neon · xhigh',
      ];
      s.ingestFrame({ paneKey: 'local::%13-hist', width: W, height: H, lines: model28, cursorX: 90, cursorY: 27, cursorVisible: false, alternateOn: true });
      const afterModel = [...fullHist.slice(61, 80), '> /model', '  ⎿  Exited /model command', '', ...makeNormalBottom(W, 'fix tilt drift')];
      s.ingestFrame({ paneKey: 'local::%13-hist', width: W, height: H, lines: afterModel, cursorX: 16, cursorY: 23, alternateOn: true });
      expectZeroResidue(s, afterModel, { viewportRows: H, chromeMode: 'pinned' });
      expect(s.getBodyLineCount()).toBe(83);

      // Now open alt+s Swarm board while composer holds draft `> fix tilt drift`
      const swarmModal28 = [
        '  ⎿  Exited /model command',
        '',
        DIV,
        '> fix tilt drift',
        DIV,
        'Swarm Board Overlay (24 posts)',
        ...Array.from({ length: 19 }, (_, k) => `  #${k + 1} worker: status update ${k}`),
        '',
        '  ↑/↓ Scroll · esc Close',
        '                                                                                         Gemini Neon · xhigh',
      ];
      expect(detectAltScreenOverlayRegions(swarmModal28, 27, W).bottomChromeStart).toBe(2);
      s.ingestFrame({ paneKey: 'local::%13-hist', width: W, height: H, lines: swarmModal28, cursorX: 90, cursorY: 27, cursorVisible: false, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%13-hist', width: W, height: H, lines: afterModel, cursorX: 16, cursorY: 23, alternateOn: true });
      expectZeroResidue(s, afterModel, { viewportRows: H, chromeMode: 'pinned' });
      expect(s.getBodyLineCount()).toBe(83);
    }

    // Case 4: Full-screen modal (no composer, scrolled internally creating topChrome) AND short 3-line conversation -> Esc
    {
      const W = 108;
      const H = 28;
      const shortBody = [
        '> check quota',
        'Ready.',
        ' ┃ Introducing Gemini Helium',
        ...Array.from({ length: 19 }, () => ''),
      ];
      const normalShort = [...shortBody, ...makeNormalBottom(W)];
      const fullScreenModal0 = [
        '└ Models & Quota',
        '',
        '  Account: user@example.com',
        '',
        ...quotaPanelLines.slice(4, 24),
        '  (1–20 of 32 lines)',
        '',
        '  ↑/↓ Scroll · esc Close',
        '                                                                                         Gemini Neon · xhigh',
      ];
      const fullScreenModalScrolled = [
        '└ Models & Quota',
        '',
        '  Account: user@example.com',
        '',
        ...quotaPanelLines.slice(8, 28),
        '  (5–24 of 32 lines)',
        '',
        '  ↑/↓ Scroll · esc Close',
        '                                                                                         Gemini Neon · xhigh',
      ];
      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%fs-modal', width: W, height: H, lines: normalShort, cursorX: 2, cursorY: 23, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%fs-modal', width: W, height: H, lines: fullScreenModal0, cursorX: 90, cursorY: 27, cursorVisible: false, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%fs-modal', width: W, height: H, lines: fullScreenModalScrolled, cursorX: 90, cursorY: 27, cursorVisible: false, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%fs-modal', width: W, height: H, lines: normalShort, cursorX: 2, cursorY: 23, alternateOn: true });
      expectZeroResidue(s, normalShort, { viewportRows: H, chromeMode: 'pinned' });
    }

    // Case 5: Defense-in-depth — unclassified bottom-half modals WITHOUT composer box (both shifted AND unshifted) -> Esc
    {
      const W = 108;
      const H = 28;
      const body22 = Array.from({ length: 22 }, (_, i) => `  transcript row ${String(i).padStart(2, '0')}: output`);
      const normal = [...body22, ...makeNormalBottom(W)];

      // 5a: Unclassified shifted bottom-half modal (no composer box, no footer hint)
      const shiftedModal = [
        ...body22.slice(16),
        'GEMINI MODELS',
        '  Weekly Limit Remaining',
        ...Array.from({ length: 20 }, (_, k) => `  CLAUDE AND GPT MODELS item ${k}`),
      ];
      const sShifted = new AltScrollStitcher();
      sShifted.ingestFrame({ paneKey: 'local::%unclass-shift', width: W, height: H, lines: normal, cursorX: 2, cursorY: 23, alternateOn: true });
      sShifted.ingestFrame({ paneKey: 'local::%unclass-shift', width: W, height: H, lines: shiftedModal, cursorX: 0, cursorY: 27, cursorVisible: false, alternateOn: true });
      sShifted.ingestFrame({ paneKey: 'local::%unclass-shift', width: W, height: H, lines: normal, cursorX: 2, cursorY: 23, alternateOn: true });
      expectZeroResidue(sShifted, normal, { viewportRows: H, chromeMode: 'pinned' });

      // 5b: Unclassified unshifted bottom-half modal (top 7 rows stay at 0..6 > 25% overlap, bottom 21 rows replaced)
      const unshiftedModal = [
        ...body22.slice(0, 7),
        'GEMINI MODELS',
        '  Weekly Limit Remaining',
        ...Array.from({ length: 18 }, (_, k) => `  CLAUDE AND GPT MODELS row ${k}`),
        '  esc to close',
      ];
      const sUnshifted = new AltScrollStitcher();
      sUnshifted.ingestFrame({ paneKey: 'local::%unclass-unshift', width: W, height: H, lines: normal, cursorX: 2, cursorY: 23, alternateOn: true });
      sUnshifted.ingestFrame({ paneKey: 'local::%unclass-unshift', width: W, height: H, lines: unshiftedModal, cursorX: 0, cursorY: 27, cursorVisible: false, alternateOn: true });
      sUnshifted.ingestFrame({ paneKey: 'local::%unclass-unshift', width: W, height: H, lines: normal, cursorX: 2, cursorY: 23, alternateOn: true });
      expectZeroResidue(sUnshifted, normal, { viewportRows: H, chromeMode: 'pinned' });
    }
  });

  it('unwraps %291 body prose & bullets, compacts wide status footer, and keeps 8-row Swarm bottomChrome pinned on 35-row desktop viewport', () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
    const WIDTH = 213;
    const HEIGHT = 56;
    const WRAP_COLS = 174;
    const DIV = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;

    const line30 =
      '  已设好 ~22:54 自动巡检：届时号 1 M1-K2 刚好完训，我会自动拉回 .pt 与完整门禁报告（切换频率、防抖指标、专家分布），同时回报号 2 M0-K3 的 Stage A/B 进度与显存峰值，届时我们决定号 1 是提档 2560 envs';
    const line31 = '  续训还是先停机省 CU！';

    const bullet0 = `  • 明天上午直接先跑通${'测'.repeat(93)}一`;
    const bullet1 = `    次性完整验证，${'验'.repeat(83)}随后直接在 S600`;
    const bullet2 = '    真机调试窗完成';
    const separateBulletA = `  • 第一条独立任务${'甲'.repeat(97)}`;
    const separateBulletB = '  • 第二条独立任务保持换行';

    const bottomChrome8 = [
      DIV,
      '> ',
      DIV,
      `  ● Swarm(Colab GPU smoke test and MoE plan)  coordinator: @colab-ops @moe-architect ${'x'.repeat(128)}`,
      `  ● Agent(worker: Swarm Worker (moe-architect))  VRAM threshold mapping ${'y'.repeat(141)}`,
      '  ● Agent(worker: Swarm Worker (colab-ops))  Running command · 2h12m52s',
      DIV,
      `\x1b[90m? for shortcuts\x1b[39m${' '.repeat(163)}\x1b[2mGemini Neon · xhigh · 2 subagent(s)\x1b[0m`,
    ];

    const body48: string[] = [
      ...Array.from({ length: 24 }, (_, k) => `  History filler line ${String(k).padStart(2, '0')}: telemetry snapshot ok`),
      '  ```bash',
      `  CUDA_VISIBLE_DEVICES=0 python train.py --exp ${'z'.repeat(162)}`,
      '  echo "done"',
      '  ```',
      `  | Track | Checkpoint ${' '.repeat(170)} | Status |`,
      `  | ----- | ---------- ${'-'.repeat(170)} | ------ |`,
      line30, // remote row 30
      line31, // remote row 31
      '',
      bullet0, // remote row 33
      bullet1, // remote row 34
      bullet2, // remote row 35
      separateBulletA, // remote row 36
      separateBulletB, // remote row 37
      '',
      '  Run /swarm board (default shortcut alt+s) to open the live board.',
      '',
      '  ● Track 1 M1-K2 & Track 2 M0-K3 running on 2 L4s',
      '',
      '',
      '',
      '',
      '',
      '',
    ];
    expect(body48).toHaveLength(48);
    const frameLines = [...body48, ...bottomChrome8];
    expect(frameLines).toHaveLength(HEIGHT);

    const stitcher = new AltScrollStitcher();
    stitcher.ingestFrame({
      paneKey: 'hongjun::%291',
      width: WIDTH,
      height: HEIGHT,
      lines: frameLines,
      cursorX: 2,
      cursorY: 49, // `> ` inside bottomChrome
      alternateOn: true,
    });

    // 1) Default `chromeMode: 'auto'` on 35-row desktop viewport stays `'pinned'` with exact viewportRows and 1-row footer!
    const vpAuto = stitcher.renderViewport({
      viewportRows: 35,
      wrapCols: WRAP_COLS,
    });
    expect(vpAuto.effectiveChromeMode).toBe('pinned');
    expect(vpAuto.lines).toHaveLength(35);
    expect(vpAuto.visualRowMap).toHaveLength(35);
    expect(vpAuto.cursorInViewport).toBe(true);
    expect(strip(vpAuto.lines[vpAuto.cursorViewportRow])).toBe('> ');
    // Entire `? for shortcuts ... Gemini Neon · xhigh · 2 subagent(s)` footer fits on 1 single bottom row!
    const footerPlain = strip(vpAuto.lines[34]);
    expect(footerPlain.startsWith('? for shortcuts')).toBe(true);
    expect(footerPlain.endsWith('Gemini Neon · xhigh · 2 subagent(s)')).toBe(true);
    expect(footerPlain.length).toBeLessThanOrEqual(WRAP_COLS);
    // 8 raw bottomChrome rows: 3 dividers + `>` + 2-row Swarm + 2-row Agent1 + 1-row Agent2 + 1-row footer = 10 visual rows
    expect(vpAuto.bottomChromeRows).toBe(10);

    // 2) Verify `%291` lines 30-31 flowed continuously into 2 visual rows (NOT 3!) with unbroken `2560 envs 续训还是先停机省 CU！`
    const plainLines = vpAuto.lines.map(strip);
    const idx30 = plainLines.findIndex((l) => l.includes('已设好 ~22:54 自动巡检'));
    expect(idx30).toBeGreaterThanOrEqual(0);
    expect(plainLines[idx30 + 1]).toContain('2560 envs 续训还是先停机省 CU！');
    expect(vpAuto.visualRowMap[idx30 + 1].softWrapped).toBe(true);
    // Next row after the 2-row paragraph is the blank separator (proving 2 rows, not 3!)
    expect(plainLines[idx30 + 2]).toBe('');

    // Verify fine-grained segments translate back to exact remote screen rows 30 & 31
    const segMap = vpAuto.visualRowMap[idx30 + 1];
    expect(segMap.segments?.length).toBe(2);
    expect(segMap.segments?.[0].logicalLine).toBe(30);
    expect(segMap.segments?.[1].logicalLine).toBe(31);
    const xuCol = segMap.segments![1].visualStartCol;
    expect(resolveVisualCellToLogical(segMap, xuCol)).toEqual({
      logicalLine: 31,
      logicalCol: 2,
    });

    // 3) Verify 3-line bullet flowed seamlessly (`一次性` without space, `S600 真机调试窗完成` with space),
    // while separate bullets A & B stayed distinct!
    const idxBullet = plainLines.findIndex((l) => l.includes('• 明天上午直接先跑通'));
    expect(idxBullet).toBeGreaterThan(idx30 + 1);
    const bulletJoined = plainLines[idxBullet] + plainLines[idxBullet + 1] + plainLines[idxBullet + 2];
    expect(bulletJoined).toContain('一次性完整验证');
    expect(bulletJoined).toContain('随后直接在 S600 真机调试窗完成');
    const idxSepB = plainLines.findIndex((l) => l.includes('• 第二条独立任务保持换行'));
    expect(idxSepB).toBeGreaterThan(idxBullet + 2);
    expect(plainLines[idxSepB].startsWith('  • 第二条独立任务保持换行')).toBe(true);
    expect(vpAuto.visualRowMap[idxSepB].softWrapped).toBeUndefined();

    // 4) Scroll UP into fenced code & pipe table -> verify zero corruption & zoom anchor stability
    const up = stitcher.scrollByVisualRows(18, {
      viewportRows: 35,
      wrapCols: WRAP_COLS,
    });
    const upPlain = up.viewport.lines.map(strip);
    expect(upPlain.some((l) => l === '  echo "done"')).toBe(true);
    expect(upPlain.some((l) => l.startsWith('  | Track | Checkpoint'))).toBe(true);
    // Footer stays pinned at row 34 while reading older history
    expect(upPlain[34]).toContain('? for shortcuts');
    expect(upPlain[34]).toContain('Gemini Neon · xhigh · 2 subagent(s)');

    // Zooming wrapCols 174 -> 140 -> 174 preserves exact anchor & hits prose cache cleanly
    const zoomed140 = stitcher.renderViewport({ viewportRows: 35, wrapCols: 140 });
    expect(zoomed140.effectiveChromeMode).toBe('pinned');
    expect(zoomed140.lines).toHaveLength(35);
    expect(strip(zoomed140.lines[34])).toContain('Gemini Neon · xhigh · 2 subagent(s)');
    const back174 = stitcher.renderViewport({ viewportRows: 35, wrapCols: WRAP_COLS });
    expect(back174.lines).toEqual(up.viewport.lines);

    // 5) Short viewport (< 18 rows) in `'auto'` mode still flips 10-row bottomChrome to `'inline'`
    const vpShortAuto = stitcher.renderViewport({ viewportRows: 14, wrapCols: WRAP_COLS });
    expect(vpShortAuto.effectiveChromeMode).toBe('inline');
  });

  it('unwraps soft-wrapped in-body user prompts (213 -> 174), preserves negative guards, and keeps sticky top prompt & anchor accurate', () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
    const WIDTH = 213;
    const WRAP_COLS = 174;
    const DIV = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;

    const plainPrompt0 =
      '> 现在我们绝不能乐观gen2没有复现出来我觉得别人的很容易就把我们打败了可能，所以最终可能使用gen2才能是冠军模型，目前的你最新的gen2是否有视频生成，上传到我的drive上吧，你直接用holomotion:1.2的账户1的网盘，里面之前已';
    const plainPrompt1 = '  经放过一些视频了，就是按照日期文件夹放的';
    const rawPrompt0 = `\x1b[1m\x1b[34m${plainPrompt0}\x1b[0m`;
    const rawPrompt1 = `\x1b[1m\x1b[34m${plainPrompt1}\x1b[0m`;

    const fullWidthPromptWithAttachment = `\x1b[1m\x1b[34m> ${'甲'.repeat(105)}\x1b[0m`;
    const fullWidthProseBeforePrompt = `  ${'乙'.repeat(105)}`;

    const bottomChrome = [
      DIV,
      '> ',
      DIV,
      `\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m${' '.repeat(145)}\x1b[2mGemini Neon · xhigh\x1b[0m`,
    ];

    const history: string[] = [
      '\x1b[1m\x1b[34m> Turn 1: 之前的排查记录\x1b[0m',
      '',
      ...Array.from({ length: 10 }, (_, k) => `  Turn 1 reply line ${String(k).padStart(2, '0')}`),
      '',
      rawPrompt0, // index 13
      rawPrompt1, // index 14
      '', // index 15
      '○ Thought for 6s', // index 16
      '● Used 2 tools', // index 17
      '  好的，我先检查 holomotion:1.2 的网盘目录。', // index 18
      '', // index 19
      // Negative guard 1: explicit Shift+Enter short prompt
      '\x1b[1m\x1b[34m> 第一行\x1b[0m', // index 20
      '\x1b[1m\x1b[34m  第二行\x1b[0m', // index 21
      '', // index 22
      // Negative guard 2: full-width prompt followed by attachment pill
      fullWidthPromptWithAttachment, // index 23
      '  ▸ 📎 1 image(s)', // index 24
      '', // index 25
      // Negative guard 3: full-width prose followed by next prompt
      fullWidthProseBeforePrompt, // index 26
      '\x1b[1m\x1b[34m> 下一轮独立提示词\x1b[0m', // index 27
      '', // index 28
      ...Array.from({ length: 28 }, (_, k) => `  Turn 4 reply line ${String(k).padStart(2, '0')}: steady output`),
    ];

    const BODY_H = 30;
    const HEIGHT = BODY_H + bottomChrome.length;
    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });

    // Frame 0: Live bottom (indices 27..56)
    const liveStart = history.length - BODY_H;
    stitcher.ingestFrame({
      paneKey: 'local::%prompt-reflow',
      width: WIDTH,
      height: HEIGHT,
      lines: [...history.slice(liveStart), ...bottomChrome],
      cursorX: 2,
      cursorY: BODY_H + 1,
      alternateOn: true,
    });

    // Scroll UP in steps into history with remote sticky overlay so `history[0..56]` is all stitched
    const SCROLLED_BODY_H = BODY_H - 3; // 2-row sticky + 1-row ↓ badge
    const makeScrolled = (start: number, stickyRaw: string) => ({
      paneKey: 'local::%prompt-reflow',
      width: WIDTH,
      height: HEIGHT,
      lines: [
        stickyRaw,
        DIV,
        ...history.slice(start, start + SCROLLED_BODY_H),
        `  ↓ ${Math.max(1, history.length - (start + SCROLLED_BODY_H))} lines`,
        ...bottomChrome,
      ],
      cursorX: 2,
      cursorY: BODY_H + 1,
      alternateOn: true,
    });

    for (const step of [
      { start: 20, sticky: rawPrompt0 },
      { start: 12, sticky: history[0] },
      { start: 0, sticky: history[0] },
    ]) {
      stitcher.ingestFrame(makeScrolled(step.start, step.sticky));
    }

    // 1) Inspect the unwrapped in-body user prompt in the stitched viewport (`213 -> 174` cols)
    const topView = stitcher.scrollByVisualRows(200, {
      viewportRows: 34,
      wrapCols: WRAP_COLS,
      chromeMode: 'pinned',
    }).viewport;
    const topPlains = topView.lines.map(strip);
    const promptRowIdx = topPlains.findIndex((l) => l.startsWith('> 现在我们绝不能乐观'));
    expect(promptRowIdx).toBeGreaterThan(0);

    // Strictly 2 continuous visual rows followed immediately by the blank line (index 15)!
    expect(topPlains[promptRowIdx] + topPlains[promptRowIdx + 1]).toBe(
      `${plainPrompt0}${plainPrompt1.slice(2)}`,
    );
    expect(topPlains[promptRowIdx + 1]).toContain('里面之前已经放过一些视频了，就是按照日期文件夹放的');
    expect(topPlains[promptRowIdx + 2]).toBe('');
    expect(topView.lines[promptRowIdx]).toContain('\x1b[1m\x1b[34m');
    expect(topView.lines[promptRowIdx + 1]).toContain('\x1b[1;34m');
    expect(topView.visualRowMap[promptRowIdx].softWrapped).toBeUndefined();
    expect(topView.visualRowMap[promptRowIdx + 1].softWrapped).toBe(true);

    // Click segments on row 1 map `已` -> remote body row of index 13 col 210 and `经` -> index 14 col 2
    const segMap = topView.visualRowMap[promptRowIdx + 1];
    expect(segMap.segments?.length).toBe(2);
    const jingVisualCol = segMap.segments![1].visualStartCol;
    expect(resolveVisualCellToLogical(segMap, jingVisualCol - 2)).toEqual({
      logicalLine: segMap.segments![0].logicalLine,
      logicalCol: 210,
    });
    expect(resolveVisualCellToLogical(segMap, jingVisualCol)).toEqual({
      logicalLine: segMap.segments![1].logicalLine,
      logicalCol: 2,
    });
    expect(segMap.segments![1].logicalLine).toBe(segMap.segments![0].logicalLine + 1);

    // 2) Negative guards stayed strictly unmerged!
    const shortIdx = topPlains.findIndex((l) => l === '> 第一行');
    expect(shortIdx).toBeGreaterThan(promptRowIdx + 2);
    expect(topPlains[shortIdx + 1]).toBe('  第二行');
    expect(topView.visualRowMap[shortIdx + 1].segments).toBeUndefined();

    const attachIdx = topPlains.findIndex((l) => l === '  ▸ 📎 1 image(s)');
    expect(attachIdx).toBeGreaterThan(shortIdx + 1);
    expect(topView.visualRowMap[attachIdx].segments).toBeUndefined();

    // 3) Scroll DOWN past the unwrapped prompt (`> 现在我们绝不能乐观...` scrolls off top):
    //    AltScrollStitcher's sticky top prompt (`isRealUserPromptBodyLine`) activates accurately!
    const pastPrompt = stitcher.scrollByVisualRows(-(promptRowIdx + 3), {
      viewportRows: 34,
      wrapCols: WRAP_COLS,
      chromeMode: 'pinned',
    }).viewport;
    expect(pastPrompt.topChromeRows).toBe(2);
    const stickyTopPlain = strip(pastPrompt.lines[0]);
    expect(stickyTopPlain.startsWith('> 现在我们绝不能乐观')).toBe(true);
    expect(stickyTopPlain.endsWith('…')).toBe(true);
    expect(strip(pastPrompt.lines[1])).toBe('─'.repeat(WRAP_COLS));
    // Verify prose-to-prompt negative guard is also visible & unmerged below
    const pastPlains = pastPrompt.lines.map(strip);
    const nextPromptIdx = pastPlains.findIndex((l) => l === '> 下一轮独立提示词');
    expect(nextPromptIdx).toBeGreaterThan(2);
    expect(pastPrompt.visualRowMap[nextPromptIdx].segments).toBeUndefined();

    // 4) Zooming wrapCols 174 -> 140 -> 174 preserves exact anchor & sticky top prompt!
    const zoomed140 = stitcher.renderViewport({
      viewportRows: 34,
      wrapCols: 140,
      chromeMode: 'pinned',
    });
    expect(zoomed140.topChromeRows).toBe(2);
    expect(strip(zoomed140.lines[0]).startsWith('> 现在我们绝不能乐观')).toBe(true);
    const back174 = stitcher.renderViewport({
      viewportRows: 34,
      wrapCols: WRAP_COLS,
      chromeMode: 'pinned',
    });
    expect(back174.lines).toEqual(pastPrompt.lines);
  });

  it('classifies live agy Goal checklist + Braille spinner (with inline or standalone ↓ N lines) as bottomChrome with zero duplication on scroll (%160 regression)', () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '');
    const WIDTH = 213;
    const HEIGHT = 56;
    const WRAP_COLS = 170;
    const DIV = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const BASE_BOTTOM = [
      DIV,
      '\x1b[94m>\x1b[39m',
      DIV,
      '  \x1b[33m●\x1b[39m Swarm(Shadow 5-cluster reproduction & Plan B co-evolution)  \x1b[37mshadow-verifier: @coordinator [done]\x1b[90m · 697 posts · \x1b[94malt+s\x1b[90m board',
      '  \x1b[38;5;220m●\x1b[39m Agent(worker: Swarm Worker (shadow-trainer-2))  \x1b[37mGenerating\x1b[90m · 398h43m1s\x1b[39m',
      DIV,
      `esc to cancel\x1b[39m${' '.repeat(162)}\x1b[2mGemini Neon · xhigh · 1 subagent(s)\x1b[0m`,
    ]; // 7 rows

    const makeGoalBlock = (opts: {
      spinner: string;
      branchChar: '⎿' | '└';
      stepLabel: string;
      elapsed: string;
      inlineBadge?: string;
    }) => {
      const left = `\x1b[36m${opts.spinner}\x1b[0m  \x1b[90m${opts.stepLabel} · Running command... ${opts.elapsed}\x1b[39m`;
      const header = opts.inlineBadge
        ? `${left}${' '.repeat(78)}\x1b[94m↓\x1b[90m ${opts.inlineBadge}\x1b[39m`
        : left;
      return [
        header,
        `\x1b[37m  ${opts.branchChar}  \x1b[33m●\x1b[39m \x1b[33mInspect holomotion 1.2 and check tilt limits\x1b[39m`,
        '     \x1b[90m○\x1b[39m Write and dispatch gen2 v4 Colab brief',
        '     \x1b[90m○\x1b[39m Monitor holomotion 1.2 implementation and probe',
        '     \x1b[90m○\x1b[39m Audit Stage 0 seed and Stage 1 launch',
        '     \x1b[90m○\x1b[39m Verify binary-searched L4 training health',
      ];
    }; // 6 rows

    const history = Array.from({ length: 80 }, (_, i) =>
      i === 12
        ? '\x1b[1m\x1b[34m> /goal 目前只有L4你直接将这个任务发送给holomotion:1.2的ai让他开始实现\x1b[0m'
        : `  HBot Training log line ${String(i).padStart(2, '0')}: holomotion gen2 v4 stage metric #${i}`
    );
    const STICKY_TOP = [history[12], DIV];

    // Test both `⎿` (live tmux %160) and `└` branch glyphs
    for (const branchChar of ['⎿', '└'] as const) {
      const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
      const liveGoal = makeGoalBlock({
        spinner: '⢿',
        branchChar,
        stepLabel: '0/5 steps',
        elapsed: '18s',
      });
      const BODY_H = HEIGHT - BASE_BOTTOM.length - liveGoal.length; // 43 rows
      const SCROLLED_BODY_H = BODY_H - 2; // 41 rows when 2-row sticky top active

      // Frame 0: live bottom with 6-row live Goal checklist + 7-row base composer/Swarm = 13 bottomChrome rows
      const frame0Lines = [...history.slice(80 - BODY_H, 80), ...liveGoal, ...BASE_BOTTOM];
      expect(frame0Lines).toHaveLength(HEIGHT);
      const r0 = stitcher.ingestFrame({
        paneKey: `hongjun::%160-${branchChar}`,
        width: WIDTH,
        height: HEIGHT,
        lines: frame0Lines,
        cursorX: 2,
        cursorY: HEIGHT - 6,
        alternateOn: true,
      });
      expect(r0.outcome).toBe('init');
      expect(r0.remoteScrolledUp).toBe(false);
      expect(stitcher.getSnapshot().bottomChrome).toHaveLength(13);
      expect(stitcher.getSnapshot().bodyLines.some((b) => strip(b.raw).includes('0/5 steps'))).toBe(false);

      // Scroll UP & DOWN repeatedly while spinner (`⡇`/`⣾`/`⠋`/`⢿`) AND inline `↓ 9 -> 6 -> 3 -> 0` animate every tick!
      const ticks = [
        { start: 28, spinner: '⡇', elapsed: '19s', badge: '9 lines · 1 turn', scrolledUp: true },
        { start: 31, spinner: '⣾', elapsed: '20s', badge: '6 lines · 1 turn', scrolledUp: true },
        { start: 34, spinner: '⠋', elapsed: '21s', badge: '3 lines', scrolledUp: true },
        { start: 28, spinner: '⠇', elapsed: '22s', badge: '9 lines · 1 turn', scrolledUp: true },
        { start: 31, spinner: '⠙', elapsed: '23s', badge: '6 lines · 1 turn', scrolledUp: true },
        { start: 34, spinner: '⠸', elapsed: '24s', badge: '3 lines', scrolledUp: true },
      ];

      for (const tick of ticks) {
        const goal = makeGoalBlock({
          spinner: tick.spinner,
          branchChar,
          stepLabel: '0/5 steps',
          elapsed: tick.elapsed,
          inlineBadge: tick.badge,
        });
        const lines = [
          ...STICKY_TOP,
          ...history.slice(tick.start, tick.start + SCROLLED_BODY_H),
          ...goal,
          ...BASE_BOTTOM,
        ];
        expect(lines).toHaveLength(HEIGHT);
        const regions = detectAltScreenOverlayRegions(lines, HEIGHT - 6, WIDTH);
        expect(regions.liveStatusHeaderRow).toBe(43);
        expect(regions.inlineBottomScrollRow).toBe(43);
        expect(regions.bottomChromeStart).toBe(43);
        expect(regions.bodyEndExclusive).toBe(43);
        expect(regions.ephemeralBottomScrollDir).toBe('down');
        expect(regions.ephemeralBottomScrollCount).toBeGreaterThan(0);

        stitcher.ingestFrame({
          paneKey: `hongjun::%160-${branchChar}`,
          width: WIDTH,
          height: HEIGHT,
          lines,
          cursorX: 2,
          cursorY: HEIGHT - 6,
          alternateOn: true,
        });

        const snap = stitcher.getSnapshot();
        expect(snap.remoteScrolledUp).toBe(tick.scrolledUp);
        expect(snap.bottomChrome).toHaveLength(13);
        // Zero checklist / spinner / `↓ N lines` leaked into `this.body`!
        expect(
          snap.bodyLines.some((b) =>
            /0\/5 steps|Inspect holomotion 1\.2|Write and dispatch|↓\s*\d+\s+lines/i.test(strip(b.raw))
          )
        ).toBe(false);
        // Right-aligned `↓ ... lines` stripped cleanly from `bottomChrome[0]` while preserving left spinner + ANSI!
        expect(strip(snap.bottomChrome[0])).not.toMatch(/↓\s*\d+\s+lines/i);
        expect(strip(snap.bottomChrome[0])).toContain(`${tick.spinner}  0/5 steps · Running command... ${tick.elapsed}`);
        expect(snap.bottomChrome[0]).toContain('\x1b[36m');
        // Remote body row range stays strictly above the live Goal checklist
        expect(stitcher.getRemoteBodyRowRange().endRow0).toBe(42);

        // Render on 170-col desktop viewport (both 56-row pinned and 35-row auto mode -> MUST stay 'pinned'!)
        const vp56 = stitcher.renderViewport({ viewportRows: 56, wrapCols: WRAP_COLS, chromeMode: 'pinned' });
        const plains56 = vp56.lines.map(strip);
        expect(plains56.filter((l) => l.includes('0/5 steps'))).toHaveLength(1);
        expect(plains56.filter((l) => l.includes('Inspect holomotion 1.2'))).toHaveLength(1);
        expect(plains56.filter((l) => l.includes('Verify binary-searched L4'))).toHaveLength(1);
        expect(plains56.some((l) => /↓\s*\d+\s+lines/i.test(l))).toBe(false);

        const vp35Auto = stitcher.renderViewport({ viewportRows: 35, wrapCols: WRAP_COLS, chromeMode: 'auto' });
        expect(vp35Auto.effectiveChromeMode).toBe('pinned');
        expect(vp35Auto.lines).toHaveLength(35);
        expect(vp35Auto.lines.map(strip).filter((l) => l.includes('0/5 steps'))).toHaveLength(1);
        expect(vp35Auto.lines.map(strip).some((l) => /↓\s*\d+\s+lines/i.test(l))).toBe(false);
      }

      // Return to live bottom (`↓ ...` disappears) -> isAtLiveBottom === true, strictly 1 checklist!
      const liveAgain = makeGoalBlock({
        spinner: '⣷',
        branchChar,
        stepLabel: '1/5 steps',
        elapsed: '28s',
      });
      stitcher.ingestFrame({
        paneKey: `hongjun::%160-${branchChar}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [...history.slice(80 - BODY_H, 80), ...liveAgain, ...BASE_BOTTOM],
        cursorX: 2,
        cursorY: HEIGHT - 6,
        alternateOn: true,
      });
      stitcher.scrollToBottom();
      const vpBack = stitcher.renderViewport({ viewportRows: 56, wrapCols: WRAP_COLS, chromeMode: 'pinned' });
      expect(vpBack.isAtLiveBottom).toBe(true);
      expect(vpBack.remoteScrolledUp).toBe(false);
      expect(vpBack.lines.map(strip).filter((l) => l.includes('1/5 steps'))).toHaveLength(1);
      expect(vpBack.lines.map(strip).filter((l) => l.includes('0/5 steps'))).toHaveLength(0);
      expect(vpBack.lines.map(strip).some((l) => /↓\s*\d+\s+lines/i.test(l))).toBe(false);
    }

    // Also verify standalone `↓ 9 lines · 1 turn` row immediately ABOVE live Goal checklist + `▸ 📎` attachment pill BELOW it
    const attachPill = '\x1b[37m▸ 📎 1 media attached (clipboard, 420 KB, image/png) (ctrl+o to expand)\x1b[39m';
    const standaloneBadge = `${' '.repeat(WIDTH - 24)}\x1b[94m↓\x1b[90m 9 lines · 1 turn\x1b[39m`;
    const stackedGoal = makeGoalBlock({ spinner: '⡇', branchChar: '⎿', stepLabel: '0/5 steps', elapsed: '12s' });
    const stackedLines = [
      ...history.slice(0, HEIGHT - BASE_BOTTOM.length - 1 - stackedGoal.length - 1),
      standaloneBadge,
      ...stackedGoal,
      attachPill,
      ...BASE_BOTTOM,
    ];
    expect(stackedLines).toHaveLength(HEIGHT);
    const stackedRegions = detectAltScreenOverlayRegions(stackedLines, HEIGHT - 6, WIDTH);
    expect(stackedRegions.ephemeralBottomCount).toBe(1);
    expect(stackedRegions.ephemeralBottomScrollDir).toBe('down');
    expect(stackedRegions.ephemeralBottomScrollCount).toBe(9);
    expect(stackedRegions.liveStatusHeaderRow).toBe(42);
    expect(stackedRegions.bottomChromeStart).toBe(42);
    expect(stackedRegions.bodyEndExclusive).toBe(41);
  });

  it('expands (0 -> 6), scrolls, and collapses (6 -> 0) live Goal checklist cleanly across both shift and cover modes with zero leaked rows', () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '');
    const WIDTH = 213;
    const HEIGHT = 56;
    const DIV = `\x1b[90m${'─'.repeat(WIDTH)}\x1b[39m`;
    const BASE_BOTTOM = [
      DIV,
      '\x1b[94m>\x1b[39m',
      DIV,
      '  ● Swarm(HBot)  Running · 42 posts · alt+s board',
      DIV,
      `esc to cancel${' '.repeat(170)}Gemini Neon · xhigh`,
    ]; // 6 rows
    const GOAL6 = [
      '\x1b[36m⣾\x1b[0m  0/5 steps · Running command... 14s',
      '  ⎿  ● Inspect holomotion 1.2 and check tilt limits',
      '     ○ Write and dispatch gen2 v4 Colab brief',
      '     ○ Monitor holomotion 1.2 implementation and probe',
      '     ○ Audit Stage 0 seed and Stage 1 launch',
      '     ○ Verify binary-searched L4 training health',
    ]; // 6 rows

    const history = Array.from(
      { length: 70 },
      (_, i) => `  Turn lifecycle transcript line ${String(i).padStart(2, '0')}: telemetry ok`
    );
    const IDLE_BODY_H = HEIGHT - BASE_BOTTOM.length; // 50
    const ACTIVE_BODY_H = IDLE_BODY_H - GOAL6.length; // 44

    for (const mode of ['shift', 'cover'] as const) {
      const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });

      // 1) Idle at live bottom (0 checklist rows, 6 bottomChrome rows)
      stitcher.ingestFrame({
        paneKey: `local::%goal-lifecycle-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [...history.slice(20, 70), ...BASE_BOTTOM],
        cursorX: 2,
        cursorY: 51,
        alternateOn: true,
      });
      expect(stitcher.getSnapshot().bottomChrome).toHaveLength(6);
      expect(stitcher.isAtLiveBottom()).toBe(true);

      // 2) Turn starts: 0 -> 6-row Goal checklist expands above composer
      const expandedBody =
        mode === 'shift'
          ? history.slice(26, 70) // body pushed up 6 rows
          : history.slice(20, 64); // bottom 6 rows covered behind Goal checklist
      stitcher.ingestFrame({
        paneKey: `local::%goal-lifecycle-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [...expandedBody, ...GOAL6, ...BASE_BOTTOM],
        cursorX: 2,
        cursorY: 51,
        alternateOn: true,
      });
      expect(stitcher.getSnapshot().bottomChrome).toHaveLength(12);
      expect(stitcher.isAtLiveBottom()).toBe(true);
      expect(stitcher.getSnapshot().bodyLines.some((b) => strip(b.raw).includes('0/5 steps'))).toBe(false);

      // 3) Scroll UP then back DOWN while Goal checklist is active with inline `↓ 10 lines`
      const goalScrolled = [
        `${GOAL6[0]}${' '.repeat(80)}\x1b[94m↓\x1b[90m 10 lines · 1 turn\x1b[39m`,
        ...GOAL6.slice(1),
      ];
      stitcher.ingestFrame({
        paneKey: `local::%goal-lifecycle-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [...history.slice(10, 10 + ACTIVE_BODY_H), ...goalScrolled, ...BASE_BOTTOM],
        cursorX: 2,
        cursorY: 51,
        alternateOn: true,
      });
      expect(stitcher.isRemoteScrolledUp()).toBe(true);
      expect(stitcher.getSnapshot().bodyLines.some((b) => strip(b.raw).includes('Inspect holomotion'))).toBe(false);

      // Return to bottom while Goal still active
      stitcher.ingestFrame({
        paneKey: `local::%goal-lifecycle-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [...expandedBody, ...GOAL6, ...BASE_BOTTOM],
        cursorX: 2,
        cursorY: 51,
        alternateOn: true,
      });
      expect(stitcher.isAtLiveBottom()).toBe(true);

      // 4) Turn finishes: 6 -> 0-row Goal checklist collapses!
      const finalBody = [
        ...history.slice(20, 68),
        '  ● Completed all 5 goal steps cleanly.',
        '  Summary ready for review.',
      ];
      expect(finalBody).toHaveLength(IDLE_BODY_H);
      stitcher.ingestFrame({
        paneKey: `local::%goal-lifecycle-${mode}`,
        width: WIDTH,
        height: HEIGHT,
        lines: [...finalBody, ...BASE_BOTTOM],
        cursorX: 2,
        cursorY: 51,
        alternateOn: true,
      });

      const snapDone = stitcher.getSnapshot();
      expect(snapDone.bottomChrome).toHaveLength(6);
      expect(stitcher.isAtLiveBottom()).toBe(true);
      expect(stitcher.isRemoteScrolledUp()).toBe(false);
      // ZERO leftover checklist or spinner rows anywhere in `this.body` or viewport!
      expect(
        snapDone.bodyLines.some((b) =>
          /0\/5 steps|Inspect holomotion|Write and dispatch|Verify binary-searched/i.test(strip(b.raw))
        )
      ).toBe(false);
      const vpDone = stitcher.renderViewport({ viewportRows: HEIGHT, wrapCols: 170, chromeMode: 'pinned' });
      expect(vpDone.isAtLiveBottom).toBe(true);
      expect(
        vpDone.lines.some((l) =>
          /0\/5 steps|Inspect holomotion|Write and dispatch|Verify binary-searched/i.test(strip(l))
        )
      ).toBe(false);
      expect(vpDone.lines.some((l) => strip(l).includes('Completed all 5 goal steps cleanly.'))).toBe(true);
    }
  });

  it('classifies live spinner + wrapped └ Tip: block and standalone spinner as bottomChrome with zero duplication on scroll, while guarding non-spinner historical bullets', () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '');
    const WIDTH = 120;
    const HEIGHT = 28;
    const DIV = '─'.repeat(WIDTH);
    const BASE_BOTTOM = [DIV, '> ', DIV, '-- INSERT --   ? for shortcuts']; // 4 rows
    const history = Array.from({ length: 50 }, (_, i) => `  Transcript row ${String(i).padStart(2, '0')}: analysis output`);

    // 1) Live spinner + wrapped 2-line `└ Tip:` block with inline `↓ 3 lines`
    const tipStitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const makeTipLines = (start: number, spinner: string, badge?: string) => {
      const header = badge ? `${spinner} Running command...${' '.repeat(40)}↓ ${badge}` : `${spinner} Running command...`;
      return [
        ...history.slice(start, start + HEIGHT - BASE_BOTTOM.length - 3),
        header,
        ' └ Tip: Use /settings to configure your environment and',
        '   customize model defaults across workspaces.',
        ...BASE_BOTTOM,
      ];
    };

    tipStitcher.ingestFrame({
      paneKey: 'local::%tip-block',
      width: WIDTH,
      height: HEIGHT,
      lines: makeTipLines(29, '⣾'),
      cursorX: 2,
      cursorY: 25,
      alternateOn: true,
    });
    expect(tipStitcher.getSnapshot().bottomChrome).toHaveLength(7); // 3-row spinner+tip + 4-row composer
    expect(tipStitcher.getSnapshot().bodyLines.some((b) => b.raw.includes('Tip: Use /settings'))).toBe(false);

    for (const step of [
      { start: 23, spinner: '⠋', badge: '6 lines' },
      { start: 26, spinner: '⠇', badge: '3 lines' },
      { start: 23, spinner: '⠙', badge: '6 lines' },
      { start: 29, spinner: '⠸', badge: undefined },
    ]) {
      tipStitcher.ingestFrame({
        paneKey: 'local::%tip-block',
        width: WIDTH,
        height: HEIGHT,
        lines: makeTipLines(step.start, step.spinner, step.badge),
        cursorX: 2,
        cursorY: 25,
        alternateOn: true,
      });
      const snap = tipStitcher.getSnapshot();
      expect(snap.bottomChrome).toHaveLength(7);
      expect(snap.bodyLines.some((b) => /Running command|Tip: Use \/settings|↓\s*\d+\s+lines/.test(b.raw))).toBe(false);
      expect(snap.bottomChrome[0]).not.toMatch(/↓\s*\d+\s+lines/);
      expect(snap.bottomChrome[0]).toBe(`${step.spinner} Running command...`);
    }
    const vpTip = tipStitcher.renderViewport({ viewportRows: HEIGHT, wrapCols: 90, chromeMode: 'pinned' });
    expect(vpTip.lines.map(strip).filter((l) => l.includes('Tip: Use /settings'))).toHaveLength(1);
    expect(vpTip.lines.map(strip).some((l) => /↓\s*\d+\s+lines/.test(l))).toBe(false);

    // 2) Standalone live spinner row (`⠋ Thinking...`) with inline `↓ 5 lines`
    const standaloneLines = [
      ...history.slice(10, 10 + HEIGHT - BASE_BOTTOM.length - 1),
      `⠋ Thinking...${' '.repeat(50)}↓ 5 lines`,
      ...BASE_BOTTOM,
    ];
    const standaloneRegions = detectAltScreenOverlayRegions(standaloneLines, 25, WIDTH);
    expect(standaloneRegions.liveStatusHeaderRow).toBe(23);
    expect(standaloneRegions.inlineBottomScrollRow).toBe(23);
    expect(standaloneRegions.bottomChromeStart).toBe(23);
    expect(standaloneRegions.bodyEndExclusive).toBe(23);
    expect(standaloneRegions.ephemeralBottomScrollDir).toBe('down');
    expect(standaloneRegions.ephemeralBottomScrollCount).toBe(5);

    // 3) Negative guard A: Historical transcript ending in `○ Thought for ...` + indented bullets WITHOUT Braille spinner
    const historicalLines = [
      ...history.slice(0, HEIGHT - BASE_BOTTOM.length - 5),
      '○ Thought for 9.0s (Evaluating memory allocation for L4 GPU...)',
      '● Ran (grep -nE "GiB|VRAM" README.md)',
      '  • Stage 1: 2048 envs / mb=8',
      '  ○ Follow-up note item',
      '    indented wrapped continuation',
      ...BASE_BOTTOM,
    ];
    const histRegions = detectAltScreenOverlayRegions(historicalLines, 25, WIDTH);
    expect(histRegions.liveStatusHeaderRow).toBeNull();
    expect(histRegions.bottomChromeStart).toBe(24); // strictly at `────`, ZERO transcript rows absorbed!
    expect(histRegions.bodyEndExclusive).toBe(24);

    // 4) Negative guard B: Accidental Braille glyph followed by 5 plain indented code lines (no branch / checklist markers)
    const codeLines = [
      ...history.slice(0, HEIGHT - BASE_BOTTOM.length - 6),
      '⠋ spinner_demo_example():',
      '    line_a = 1',
      '    line_b = 2',
      '    line_c = 3',
      '    line_d = 4',
      '    return line_a + line_b',
      ...BASE_BOTTOM,
    ];
    const codeRegions = detectAltScreenOverlayRegions(codeLines, 25, WIDTH);
    expect(codeRegions.liveStatusHeaderRow).toBeNull();
    expect(codeRegions.bottomChromeStart).toBe(24);

    // 5) Negative guard C: `○ Thought for ...` directly above a live `⠋ Thinking...` absorbs ONLY `⠋ Thinking...`
    const mixedLines = [
      ...history.slice(0, HEIGHT - BASE_BOTTOM.length - 2),
      '○ Thought for 12s (Done inspecting files)',
      '⠋ Thinking...',
      ...BASE_BOTTOM,
    ];
    const mixedRegions = detectAltScreenOverlayRegions(mixedLines, 25, WIDTH);
    expect(mixedRegions.liveStatusHeaderRow).toBe(23);
    expect(mixedRegions.bottomChromeStart).toBe(23);
    expect(mixedRegions.bodyEndExclusive).toBe(23);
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

    // fastScroll bursts (used by scroll-to-bottom button) supersede stale slow wheel ops,
    // keep up to MAX_FAST_SCROLL_WHEEL_TICKS_PER_OP (100) ticks in ONE single op without
    // eviction, and preserve non-wheel keyboard/paste barriers.
    const fastOps: PendingInputOp[] = [];
    enqueuePaneTermInputOp(fastOps, up.repeat(18)); // 6 queued slow wheel ops
    enqueuePaneTermInputOp(fastOps, 'hello\nworld'); // paste barrier
    enqueuePaneTermInputOp(fastOps, down.repeat(80), MAX_COALESCED_WHEEL_TICKS_PER_OP, {
      fastScroll: true,
    });
    expect(fastOps.length).toBe(2);
    expect(fastOps[0]).toEqual({ kind: 'paste', data: 'hello\nworld' });
    expect(fastOps[1]).toMatchObject({
      kind: 'input',
      isWheel: true,
      fastScroll: true,
      wheelTicks: 80,
    });

    // Excess fastScroll bursts > 100 ticks split cleanly without dropping earlier fast chunks
    const hugeOps: PendingInputOp[] = [];
    enqueuePaneTermInputOp(hugeOps, down.repeat(135), MAX_COALESCED_WHEEL_TICKS_PER_OP, {
      fastScroll: true,
    });
    expect(hugeOps.map((o) => o.wheelTicks)).toEqual([
      MAX_FAST_SCROLL_WHEEL_TICKS_PER_OP,
      35,
    ]);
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

  it('propagates cross-line tmux SGR carry-over for Question 2/4 across wrapCols: null, 177 (Desktop), and 48 (Mobile)', () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '');
    const WIDTH = 213;
    const DIV = `\x1b[90m${'─'.repeat(WIDTH)}`;
    const OPT1_ROW0 =
      '> 1. (Recommended) 按地形路段动态分段配置策略，支持4档模式：normal(常规直道允许正常绕障与提速) / cautious(窄道与湿滑坡段降速并收紧横向绕障幅度) / strict(冰面窄弯禁绕) /';
    const OPT1_ROW1 = 'stair(楼梯段自动限速<=0.6m/s且禁止横向大绕防掉出楼梯）';
    const OPT2 = '  2. 只做路径级统一参数，不区分路段级避障模式';
    const OPT3 = '  3. 手动指定全图单一限速阈值';

    // Exact raw tmux 3.4 capture-pane -e -p lines with cross-line SGR carry-over:
    // - `\x1b[94m` on OPT1_ROW0 carries across `\n` into OPT1_ROW1 and cancels at `\x1b[39m` on OPT2
    // - `\x1b[90m` on DIV carries into `? for shortcuts\x1b[39m` footer
    const frameLines = [
      '  Question 2/4 · 请选择楼梯与窄弯路段避障策略',
      '',
      `\x1b[94m${OPT1_ROW0}`,
      OPT1_ROW1,
      `\x1b[39m${OPT2}`,
      OPT3,
      '',
      ...Array.from({ length: 12 }, () => ''),
      DIV,
      '? for shortcuts\x1b[39m  ↑/↓ navigate  enter select  esc cancel',
    ];

    const stitcher = new AltScrollStitcher({ maxBodyLines: 400 });
    const res = stitcher.ingestFrame({
      paneKey: 'go2::%105',
      width: WIDTH,
      height: frameLines.length,
      lines: frameLines,
      cursorX: 0,
      cursorY: 2,
      alternateOn: true,
    });
    expect(res.outcome).toBe('init');

    // 1) Unwrapped (`wrapCols: null`): both raw rows of option 1 carry `\x1b[94m` and end cleanly; option 2 is white; footer carries `\x1b[90m`
    const unwrapped = stitcher.renderViewport({
      viewportRows: frameLines.length,
      wrapCols: null,
      chromeMode: 'pinned',
    });
    const unwrappedPlains = unwrapped.lines.map(strip);
    const uOpt1Idx = unwrappedPlains.findIndex((l) => l.startsWith('> 1. (Recommended)'));
    expect(uOpt1Idx).toBeGreaterThanOrEqual(0);
    expect(unwrapped.lines[uOpt1Idx]).toBe(`\x1b[94m${OPT1_ROW0}\x1b[0m`);
    expect(unwrapped.lines[uOpt1Idx + 1]).toBe(`\x1b[94m${OPT1_ROW1}\x1b[0m`);
    expect(unwrapped.lines[uOpt1Idx + 2]).toBe(OPT2);
    const uFooter = unwrapped.lines.find((l) => strip(l).includes('? for shortcuts'))!;
    expect(uFooter.startsWith('\x1b[90m')).toBe(true);

    // 2) Desktop wrapped (`wrapCols: 177`): joins OPT1_ROW0 + OPT1_ROW1 with ZERO `\x1b[0m` before `stair(楼`, both visual rows stay blue, option 2 stays white
    const desktop = stitcher.renderViewport({
      viewportRows: 30,
      wrapCols: 177,
      chromeMode: 'pinned',
    });
    const dPlains = desktop.lines.map(strip);
    const dOpt1Idx = dPlains.findIndex((l) => l.startsWith('> 1. (Recommended)'));
    expect(dOpt1Idx).toBeGreaterThanOrEqual(0);
    expect(dPlains[dOpt1Idx]).toMatch(/strict\(冰面窄弯禁绕\) \/ stair\(楼$/);
    expect(dPlains[dOpt1Idx + 1]).toBe('梯段自动限速<=0.6m/s且禁止横向大绕防掉出楼梯）');
    expect(dPlains[dOpt1Idx + 2]).toBe(OPT2);

    const dRow0 = desktop.lines[dOpt1Idx];
    const dRow1 = desktop.lines[dOpt1Idx + 1];
    const dRow2 = desktop.lines[dOpt1Idx + 2];
    const stairPos = dRow0.indexOf('stair(楼');
    expect(stairPos).toBeGreaterThan(0);
    expect(dRow0.startsWith('\x1b[94m')).toBe(true);
    expect(dRow0.slice(0, stairPos)).not.toContain('\x1b[0m');
    expect(dRow0.slice(0, stairPos)).not.toContain('\x1b[39m');
    expect(dRow1.startsWith('\x1b[94m')).toBe(true);
    expect(dRow2).toBe(OPT2);

    // 3) Mobile wrapped (`wrapCols: 48`): every visual row of option 1 stays continuously blue, option 2 stays white
    const mobile = stitcher.renderViewport({
      viewportRows: 40,
      wrapCols: 48,
      chromeMode: 'pinned',
    });
    const mPlains = mobile.lines.map(strip);
    const mOpt1Start = mPlains.findIndex((l) => l.startsWith('> 1. (Recommended)'));
    const mOpt2Start = mPlains.findIndex((l) => l.startsWith('  2. 只做路径级统一参数'));
    expect(mOpt1Start).toBeGreaterThanOrEqual(0);
    expect(mOpt2Start).toBeGreaterThan(mOpt1Start + 2);
    for (let r = mOpt1Start; r < mOpt2Start; r++) {
      const line = mobile.lines[r];
      expect(line.startsWith('\x1b[94m')).toBe(true);
      const beforeTrailReset = line.endsWith('\x1b[0m') ? line.slice(0, -4) : line;
      expect(beforeTrailReset).not.toContain('\x1b[0m');
      expect(beforeTrailReset).not.toContain('\x1b[39m');
    }
    expect(mobile.lines[mOpt2Start]).not.toContain('\x1b[94m');

    // 4) Subsequent ingestFrame (with option 2 now selected, or bold+blue->yellow + compound \x1b[0;2;3m carry-over) normalizes cleanly
    const frame2Lines = [
      '  Question 2/4 · 请选择楼梯与窄弯路段避障策略',
      '',
      `  1. (Recommended) ${OPT1_ROW0.slice(19)}`,
      OPT1_ROW1,
      `\x1b[94m> ${OPT2.slice(2)}`,
      `\x1b[39m${OPT3}`,
      '\x1b[1m\x1b[34mstair(楼梯段)',
      '\x1b[33m?\x1b[0m 备注',
      '\x1b[2;3m  ↳ \x1b[1mRecap: \x1b[0;2;3m原入口仍可能命中旧页',
      '           面缓存。',
      '\x1b[0m',
      ...Array.from({ length: 8 }, () => ''),
      DIV,
      '? for shortcuts\x1b[39m  ↑/↓ navigate  enter select  esc cancel',
    ];
    stitcher.ingestFrame({
      paneKey: 'go2::%105',
      width: WIDTH,
      height: frame2Lines.length,
      lines: frame2Lines,
      cursorX: 0,
      cursorY: 4,
      alternateOn: true,
    });
    const v2 = stitcher.renderViewport({
      viewportRows: frame2Lines.length,
      wrapCols: null,
      chromeMode: 'pinned',
    });
    expect(v2.lines.some((l) => l === '\x1b[1;33m?\x1b[0m 备注')).toBe(true);
    expect(v2.lines.some((l) => l === '\x1b[2;3m           面缓存。\x1b[0m')).toBe(true);
    expect(v2.lines.some((l) => l === `\x1b[94m> ${OPT2.slice(2)}\x1b[0m`)).toBe(true);
    expect(v2.lines.some((l) => l === OPT3)).toBe(true);
  });

  it('keeps /usage modal classified across cursor-hidden live-spinner ticks on running panes (213x56 & 105x19) and clears unclassified running modals on Esc', () => {
    const RESIDUE_RE =
      /Account: yy1695651|GEMINI MODELS|CLAUDE AND GPT MODELS|Weekly Limit Remaining|Five Hour Limit Remaining|Models & Quota|esc Close/;

    // Case 1: Exact go2:2.5 213x56 running pane (stickyTop + liveStatus + Swarm + esc to cancel)
    // with 100-line history -> /usage open -> spinner tick parks hidden cursor at row 12 ->
    // Goal checklist expands parking cursor at row 10 -> cursor at row 0 -> Esc restores history cleanly.
    {
      const W = 213;
      const H = 56;
      const DIV = '─'.repeat(W);
      const sticky = ['> /swarm 开始实现', DIV];
      const all = Array.from(
        { length: 100 },
        (_, i) => `  • hist row ${String(i).padStart(3, '0')}: PCHIP trajectory check`
      );
      const makeNormal = (start: number, sec: number, extra: string[] = []) => [
        ...sticky,
        ...all.slice(start, start + 46 - extra.length),
        `⣿ All worker suites pass completely, confirming cross-language PCHIP and schema parity... ${sec}s`,
        ...extra,
        '└ Tip: Use /context to see what files are in the conversation.',
        DIV,
        '>',
        DIV,
        '  ● Swarm(2-Tier Handheld Takeover & Stair-Safe Obstacle Avoidance)  Done · 140 posts · alt+s board · alt+x dismiss',
        DIV,
        `esc to cancel${' '.repeat(W - 32)}Gemini Neon · xhigh`,
      ];
      const quotaLines = [
        '└ Models & Quota',
        '',
        '  Account: yy1695651@gmail.com',
        '',
        'GEMINI MODELS',
        '  Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)',
        '',
        '  Weekly Limit Remaining',
        '    [██████████████████████████████████████░░░░░░░░░░░░] 73.02%',
        '    Refreshes in 3d 18h 35m',
        '',
        '  Five Hour Limit Remaining',
        '    [██████████████████████████████████████████████████] 99.80%',
        '    Refreshes in 4h 56m',
        '',
        '',
        'CLAUDE AND GPT MODELS',
        '  Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
        '',
        '  Weekly Limit Remaining',
        '    [██████████████████████████████████████████████████] 100.00%',
        '    Quota available',
        '',
        '  Five Hour Limit Remaining',
        '    [██████████████████████████████████████████████████] 100.00%',
        '    Quota available',
        '',
        'PLAN  Google AI Ultra',
        '  You are subscribed to the best Google AI plan.',
        '',
        '  │Within each group, models share a weekly limit and a 5-hour limit.',
        '  │consumed proportionally.',
        '  │longer with shorter tasks.',
        '  │limit smooths out aggregate demand.',
        '  │across all users.',
        '  │tier.',
        '',
        '  ↑/↓ Scroll · pgup/pgdown Page · ctrl+end Bottom · ctrl+home Top · esc Close',
        `${' '.repeat(W - 19)}Gemini Neon · xhigh`,
      ];
      const makeUsage = (start: number, sec: number, extra: string[] = []) => [
        ...sticky,
        ...all.slice(start, start + 10 - extra.length),
        `⣿ All worker suites pass completely, confirming cross-language PCHIP and schema parity... ${sec}s`,
        ...extra,
        '└ Tip: Use /context to see what files are in the conversation.',
        DIV,
        '>',
        DIV,
        ...quotaLines,
      ];

      expect(detectAltScreenOverlayRegions(makeUsage(90, 44), 12, W, false).bottomChromeStart).toBe(12);
      expect(detectAltScreenOverlayRegions(makeUsage(90, 44), 0, W, false).bottomChromeStart).toBe(12);

      const s = new AltScrollStitcher();
      for (const st of [0, 12, 24, 36, 48, 54]) {
        s.ingestFrame({
          paneKey: 'local::%105-running',
          width: W,
          height: H,
          lines: makeNormal(st, 40),
          cursorX: 2,
          cursorY: 51,
          alternateOn: true,
        });
      }
      expect(s.getBodyLineCount()).toBe(100);

      // Open /usage, then live spinner ticks & expands while cursorVisible === false
      s.ingestFrame({
        paneKey: 'local::%105-running',
        width: W,
        height: H,
        lines: makeUsage(90, 41),
        cursorX: 195,
        cursorY: 55,
        cursorVisible: false,
        alternateOn: true,
      });
      s.ingestFrame({
        paneKey: 'local::%105-running',
        width: W,
        height: H,
        lines: makeUsage(90, 42),
        cursorX: 120,
        cursorY: 12,
        cursorVisible: false,
        alternateOn: true,
      });
      s.ingestFrame({
        paneKey: 'local::%105-running',
        width: W,
        height: H,
        lines: makeUsage(92, 43, ['  ✓ Check 1', '  ● Check 2']),
        cursorX: 30,
        cursorY: 10,
        cursorVisible: false,
        alternateOn: true,
      });
      s.ingestFrame({
        paneKey: 'local::%105-running',
        width: W,
        height: H,
        lines: makeUsage(90, 44),
        cursorX: 0,
        cursorY: 0,
        cursorVisible: false,
        alternateOn: true,
      });

      // Press Esc: normal running frame returns
      s.ingestFrame({
        paneKey: 'local::%105-running',
        width: W,
        height: H,
        lines: makeNormal(54, 45),
        cursorX: 2,
        cursorY: 51,
        alternateOn: true,
      });

      const snap = s.getSnapshot();
      expect(snap.bodyLines.length).toBe(100);
      expect(snap.remoteScrolledUp).toBe(false);
      expect(snap.bodyLines.some((b) => RESIDUE_RE.test(b.raw))).toBe(false);
      expect(snap.bodyLines[0].raw).toContain('hist row 000');
      expect(snap.bodyLines[99].raw).toContain('hist row 099');
      const vp = s.renderViewport({ viewportRows: 37, wrapCols: 184, chromeMode: 'pinned' });
      expect(vp.isAtLiveBottom).toBe(true);
      expect(vp.remoteScrolledUp).toBe(false);
      expect(vp.lines.some((l) => RESIDUE_RE.test(l))).toBe(false);
    }

    // Case 2: Unzoomed 6-split 105x19 running pane where liveStatus sits at rows 0..1 above composer rows 2..4
    {
      const W = 105;
      const H = 19;
      const DIV = '─'.repeat(W);
      const body11 = Array.from({ length: 11 }, (_, i) => `  • row ${String(i).padStart(2, '0')}: 6-split log`);
      const makeNormal19 = (sec: number) => [
        ...body11,
        `⣿ All worker suites pass... ${sec}s`,
        '└ Tip: Use /context',
        DIV,
        '>',
        DIV,
        '  ● Swarm(...) Done',
        DIV,
        `esc to cancel${' '.repeat(W - 32)}Gemini Neon · xhigh`,
      ];
      const makeUsage19 = (sec: number) => [
        `⣿ All worker suites pass... ${sec}s`,
        '└ Tip: Use /context',
        DIV,
        '>',
        DIV,
        '└ Models & Quota',
        '',
        '  Account: yy1695651@gmail.com',
        '',
        'GEMINI MODELS',
        '  Models within this group: Gemini Neon',
        '',
        '  Weekly Limit Remaining',
        '    [██████████] 73.02%',
        '  (1–6 of 33 lines)',
        '',
        '',
        '  ↑/↓ Scroll · pgup/pgdown Page · esc Close',
        `${' '.repeat(W - 19)}Gemini Neon · xhigh`,
      ];

      expect(detectAltScreenOverlayRegions(makeUsage19(44), 0, W, false).bottomChromeStart).toBe(0);
      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%105-19', width: W, height: H, lines: makeNormal19(43), cursorX: 2, cursorY: 14, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%105-19', width: W, height: H, lines: makeUsage19(43), cursorX: 90, cursorY: 18, cursorVisible: false, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%105-19', width: W, height: H, lines: makeUsage19(44), cursorX: 10, cursorY: 0, cursorVisible: false, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%105-19', width: W, height: H, lines: makeNormal19(45), cursorX: 2, cursorY: 14, alternateOn: true });

      const snap = s.getSnapshot();
      expect(snap.bodyLines.length).toBe(11);
      expect(snap.remoteScrolledUp).toBe(false);
      expect(snap.bodyLines.some((b) => RESIDUE_RE.test(b.raw) || /^⣿/.test(b.raw))).toBe(false);
    }

    // Case 3: Unclassified running modal without composer box -> Esc cleans tail, while genuine
    // scroll-up with Goal checklist growth + inline ↓ 10 lines preserves cached newer history.
    {
      const W = 213;
      const H = 56;
      const DIV = '─'.repeat(W);
      const sticky = ['> /swarm 开始实现', DIV];
      const transcript = Array.from({ length: 60 }, (_, i) => `  • line ${String(i).padStart(2, '0')}: telemetry`);
      const liveBottom = [
        '⣿ Running workers... 45s',
        '└ Tip: Use /context',
        DIV,
        '>',
        DIV,
        '  ● Swarm(...) Done',
        DIV,
        `esc to cancel${' '.repeat(W - 32)}Gemini Neon · xhigh`,
      ];
      const normal = [...sticky, ...transcript.slice(14, 60), ...liveBottom];
      const unclassModal = [
        ...sticky,
        ...transcript.slice(48, 60),
        ...Array.from({ length: 40 }, (_, i) => `  GEMINI MODELS unclassified row ${i}`),
        '  ↑/↓ Scroll · esc Close',
        `${' '.repeat(W - 19)}Gemini Neon · xhigh`,
      ];
      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%unclass-run', width: W, height: H, lines: normal, cursorX: 2, cursorY: 51, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%unclass-run', width: W, height: H, lines: unclassModal, cursorX: 0, cursorY: 0, cursorVisible: false, alternateOn: true });
      s.ingestFrame({ paneKey: 'local::%unclass-run', width: W, height: H, lines: normal, cursorX: 2, cursorY: 51, alternateOn: true });
      expect(s.isRemoteScrolledUp()).toBe(false);
      expect(s.getSnapshot().bodyLines.some((b) => RESIDUE_RE.test(b.raw))).toBe(false);

      // Genuine scroll-up + checklist growth + inline ↓ 10 lines must preserve cached newer tail
      const scrolledUp = [
        ...sticky,
        ...transcript.slice(6, 50),
        `⣿ Running workers... 46s${' '.repeat(120)}↓ 10 lines`,
        '  ✓ Step 1 done',
        '  ● Step 2 running',
        '└ Tip: Use /context',
        DIV,
        '>',
        DIV,
        '  ● Swarm(...) Done',
        DIV,
        `esc to cancel${' '.repeat(W - 32)}Gemini Neon · xhigh`,
      ];
      s.ingestFrame({ paneKey: 'local::%unclass-run', width: W, height: H, lines: scrolledUp, cursorX: 2, cursorY: 51, alternateOn: true });
      expect(s.isRemoteScrolledUp()).toBe(true);
      expect(s.getSnapshot().bodyLines.some((b) => b.raw.includes('line 59'))).toBe(true);
    }
  });

  it('resets cleanly on pre-SIGWINCH zoom/unzoom width reflows (106x37 -> 213x56, 106x56 -> 213x56, 213x56 -> 106x37, divider-free) without duplicating text or stranding narrow tail lines', () => {
    const shared3 = [
      '      • 新增缓存与批量采集单测：apps/server/src/__tests__/poll-performance.test.ts。',
      '  • e096d78 — perf(server): stagger remote polls, cache extra tmux sockets & add adaptive idle backoff：',
      '      • apps/server/src/drivers/local-tmux-sockets.ts：缓存 /proc/net/unix 额外 socket 发现（10s）。',
    ];

    // Case 1: 106x37 -> 213x56 pre-SIGWINCH zoom (host:7.1 regression)
    {
      const W = 213;
      const H = 56;
      const DIV = '─'.repeat(W);
      const DIV106 = '─'.repeat(106);
      const preZoom106 = [
        '> 可以帮我优化下这个扫描',
        DIV106,
        ...shared3,
        '      • apps/server/src/ws/pane-term.ts：单窗格终端 WebSocket 在连续 2.5s 无画面变动后自动降频至 450',
        '      ms (本机) / 750 ms (远端)，输入/滚动或输出变化瞬间切回快速轮询。',
        '',
        '',
        '  3. 验证与后续进一步压低 CPU 说明',
        '',
        '  • 验证：shared / server / web 编译通过，服务端 Vitest 33/33 文件、328/328 用例通过，前端单测 27/27',
        '  通过，零残留 tmux socket；agent-monitor.service 已重启 active，/api/health 与静态资源均返回 HTTP',
        '  200。',
        '  • 关于剩余 ~12.9% CPU（其中 sys=5.8%）：V8 CPU Profile 确认剩余开销大头已不再是同步 JS 解析，而是每',
        '  1.5s 轮询 4 台主机 + 打开的实时终端标签页频繁 fork()/execFile() 拉起 tmux/ssh/kitten 子进程（190 MB',
        '  Node 进程每次 uv_spawn 约占 2~3 ms 内核 sys 时间）。如果希望把常驻 CPU 进一步压到',
        '  ~3~5%，后续可以在设置中将轮询周期调至 2500~3000 ms，或把本机/远端 list-panes + capture-pane',
        '  合并为单次命令 / 持久控制连接。',
        ...Array.from({ length: 12 }, () => ''),
        DIV106,
        '>',
        DIV106,
        '  ● Swarm(Edge-to-Edge Terminal Fill & Live Agy Account Switcher) Done · 318 posts · alt+s board',
        DIV106,
        '-- INSERT -- ? for shortcuts                                                     Gemini Neon · xhigh',
        ...Array.from({ length: 19 }, () => ''),
      ];
      const postZoom213 = [
        '> 可以帮我优化下这个扫描',
        DIV,
        ...Array.from({ length: 29 }, (_, i) => `  • earlier 213-col item ${i}`),
        ...shared3,
        '      • apps/server/src/ws/pane-term.ts：单窗格终端 WebSocket 在连续 2.5s 无画面变动后自动降频至 450 ms（本机）/ 750 ms（远端），输入/滚动或输出变化瞬间切回快速轮询。',
        '',
        '',
        '  3. 验证与后续进一步压低 CPU 说明',
        '',
        '  • 验证：shared / server / web 编译通过，服务端 Vitest 33/33 文件、328/328 用例通过，前端单测 27/27 通过，零残留 tmux socket；agent-monitor.service 已重启 active，/api/health 与静态资源均返回 HTTP 200。',
        '  • 关于剩余 ~12.9% CPU（其中 sys=5.8%）：V8 CPU Profile 确认剩余开销大头已不再是同步 JS 解析，而是每 1.5s 轮询 4 台主机 + 打开的实时终端标签页频繁 fork()/execFile() 拉起 tmux/ssh/kitten 子进程（190 MB Node',
        '  进程每次 uv_spawn 约占 2~3 ms 内核 sys 时间）。如果希望把常驻 CPU 进一步压到 ~3~5%，后续可以在设置中将轮询周期调至 2500~3000 ms，或把本机/远端 list-panes + capture-pane 合并为单次命令 / 持久控制连接。',
        '',
        '─'.repeat(60),
        '> 这个/usage按了esc还是不会关掉有问题，但是刷新下就好了',
        '  ▸ 📎 1 image(s) (233 KB)  (ctrl+o to expand)',
        '',
        '⣿ Loading...',
        DIV,
        '>',
        DIV,
        '  ● Swarm(Edge-to-Edge Terminal Fill & Live Agy Account Switcher)  Done · 318 posts · alt+s board · alt+x dismiss',
        DIV,
        `-- INSERT -- esc to cancel${' '.repeat(W - 45)}Gemini Neon · xhigh`,
      ];

      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%158', width: W, height: H, lines: preZoom106, cursorX: 2, cursorY: 32, alternateOn: true });
      const res = s.ingestFrame({ paneKey: 'local::%158', width: W, height: H, lines: postZoom213, cursorX: 2, cursorY: 51, alternateOn: true });
      expect(res.outcome).toBe('reset');
      const snap = s.getSnapshot();
      expect(snap.remoteScrolledUp).toBe(false);
      expect(snap.bodyLines.filter((b) => b.raw.includes('3. 验证与后续进一步压低 CPU 说明'))).toHaveLength(1);
      expect(snap.bodyLines.some((b) => b.raw.includes('ms (本机) / 750 ms'))).toBe(false);
      const vp = s.renderViewport({ viewportRows: 37, wrapCols: 184, chromeMode: 'pinned' });
      expect(vp.isAtLiveBottom).toBe(true);
    }

    // Case 2: 106x56 -> 213x56 pre-SIGWINCH zoom where narrow composer was classified as bottomChrome
    {
      const W = 213;
      const H = 56;
      const DIV = '─'.repeat(W);
      const DIV106 = '─'.repeat(106);
      const preZoom106_56 = [
        '> 可以帮我优化下这个扫描',
        DIV106,
        ...Array.from({ length: 30 }, (_, i) => `  pre-106 wrapped line ${i}`),
        ...shared3,
        '      ms (本机) / 750 ms (远端)，输入/滚动或输出变化瞬间切回快速轮询。',
        '',
        '',
        '  3. 验证与后续进一步压低 CPU 说明',
        '',
        '  • 验证：shared / server / web 编译通过，服务端 Vitest 33/33 文件、328/328 用例通过，前端单测 27/27',
        '  通过，零残留 tmux socket；agent-monitor.service 已重启 active，/api/health 与静态资源均返回 HTTP',
        '  200。',
        '  • 关于剩余 ~12.9% CPU（其中 sys=5.8%）：V8 CPU Profile 确认剩余开销大头已不再是同步 JS 解析，而是每',
        '  1.5s 轮询 4 台主机 + 打开的实时终端标签页频繁 fork()/execFile() 拉起 tmux/ssh/kitten 子进程（190 MB',
        '  Node 进程每次 uv_spawn 约占 2~3 ms 内核 sys 时间）。如果希望把常驻 CPU 进一步压到',
        '  ~3~5%，后续可以在设置中将轮询周期调至 2500~3000 ms，或把本机/远端 list-panes + capture-pane',
        '  合并为单次命令 / 持久控制连接。',
        '',
        DIV106,
        '>',
        DIV106,
        '  ● Swarm(Edge-to-Edge Terminal Fill & Live Agy Account Switcher) Done · 318 posts · alt+s board',
        DIV106,
        '-- INSERT -- ? for shortcuts                                                     Gemini Neon · xhigh',
      ];
      const postZoom213 = [
        '> 可以帮我优化下这个扫描',
        DIV,
        ...Array.from({ length: 31 }, (_, i) => `  • earlier 213-col item ${i}`),
        ...shared3,
        '',
        '',
        '  3. 验证与后续进一步压低 CPU 说明',
        '',
        '  • 验证：shared / server / web 编译通过，服务端 Vitest 33/33 文件、328/328 用例通过，前端单测 27/27 通过，零残留 tmux socket；agent-monitor.service 已重启 active，/api/health 与静态资源均返回 HTTP 200。',
        '  • 关于剩余 ~12.9% CPU（其中 sys=5.8%）：V8 CPU Profile 确认剩余开销大头已不再是同步 JS 解析，而是每 1.5s 轮询 4 台主机 + 打开的实时终端标签页频繁 fork()/execFile() 拉起 tmux/ssh/kitten 子进程（190 MB Node',
        '  进程每次 uv_spawn 约占 2~3 ms 内核 sys 时间）。如果希望把常驻 CPU 进一步压到 ~3~5%，后续可以在设置中将轮询周期调至 2500~3000 ms，或把本机/远端 list-panes + capture-pane 合并为单次命令 / 持久控制连接。',
        '',
        '─'.repeat(60),
        '> 这个/usage按了esc还是不会关掉有问题，但是刷新下就好了',
        '  ▸ 📎 1 image(s) (233 KB)  (ctrl+o to expand)',
        '',
        '⣿ Loading...',
        DIV,
        '>',
        DIV,
        '  ● Swarm(Edge-to-Edge Terminal Fill & Live Agy Account Switcher)  Done · 318 posts · alt+s board · alt+x dismiss',
        DIV,
        `-- INSERT -- esc to cancel${' '.repeat(W - 45)}Gemini Neon · xhigh`,
      ];

      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%158-56', width: W, height: H, lines: preZoom106_56, cursorX: 2, cursorY: 51, alternateOn: true });
      const res = s.ingestFrame({ paneKey: 'local::%158-56', width: W, height: H, lines: postZoom213, cursorX: 2, cursorY: 51, alternateOn: true });
      expect(res.outcome).toBe('reset');
      expect(s.isRemoteScrolledUp()).toBe(false);
      expect(s.getSnapshot().bodyLines.filter((b) => b.raw.includes('3. 验证与后续进一步压低 CPU 说明'))).toHaveLength(1);
    }

    // Case 3: 213x56 -> 106x37 unzoom pre-SIGWINCH truncated lines -> post-SIGWINCH
    {
      const W = 106;
      const H = 37;
      const DIV = '─'.repeat(W);
      const preUnzoom = [
        '> 可以帮我优化下这个扫描',
        DIV,
        ...Array.from({ length: 12 }, (_, i) => `  • truncated 213-col line ${i} cut at 106`),
        ...shared3,
        ...Array.from({ length: 20 }, (_, i) => `  • truncated wide line ${i} missing right half`),
      ];
      const postUnzoom = [
        '> 可以帮我优化下这个扫描',
        DIV,
        ...shared3,
        ...Array.from({ length: 26 }, (_, i) => `  • properly 106-col rewrapped line ${i}`),
        DIV,
        '>',
        DIV,
        '  ● Swarm(...) Done',
        DIV,
        `-- INSERT -- ? for shortcuts${' '.repeat(W - 47)}Gemini Neon · xhigh`,
      ];

      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%158-unzoom', width: W, height: H, lines: preUnzoom, cursorX: 2, cursorY: 36, alternateOn: true });
      const res = s.ingestFrame({ paneKey: 'local::%158-unzoom', width: W, height: H, lines: postUnzoom, cursorX: 2, cursorY: 32, alternateOn: true });
      expect(res.outcome).toBe('reset');
      expect(s.isRemoteScrolledUp()).toBe(false);
      expect(s.getSnapshot().bodyLines.some((b) => b.raw.includes('truncated'))).toBe(false);
    }

    // Case 4: Divider-free TUI width reflow with 3 shared short lines + 15+ rewrapped overlap lines
    {
      const W = 213;
      const H = 40;
      const shortShared = ['  Section A: summary', '  Section B: metrics', '  Section C: details'];
      const pre = [
        ...shortShared,
        ...Array.from({ length: 20 }, (_, i) => `  narrow 100-col wrapped fragment ${i}`),
        ...Array.from({ length: 17 }, () => ''),
      ];
      const post = [
        ...Array.from({ length: 15 }, (_, i) => `  wide 200-col earlier paragraph ${i}`),
        ...shortShared,
        ...Array.from({ length: 22 }, (_, i) => `  wide 200-col reflowed paragraph ${i}`),
      ];

      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%nodiv-reflow', width: W, height: H, lines: pre, cursorX: 0, cursorY: 22, alternateOn: true });
      const res = s.ingestFrame({ paneKey: 'local::%nodiv-reflow', width: W, height: H, lines: post, cursorX: 0, cursorY: 39, alternateOn: true });
      expect(res.outcome).toBe('reset');
      expect(s.isRemoteScrolledUp()).toBe(false);
      expect(s.getSnapshot().bodyLines.some((b) => b.raw.includes('narrow 100-col'))).toBe(false);
    }
  });

  it('strips ↓ N lines both inline on └ Tip: and standalone between └ Tip: and composer on short 106x18 mobile panes and fills viewport cleanly once backfilled', () => {
    const W = 106;
    const H = 18;
    const DIV = '─'.repeat(W);
    const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');

    // Case 1: Inline `↓ 9 lines` right-aligned on `└ Tip:` row (host:6.2 mobile screenshot regression)
    {
      const lines = [
        '> 帮我检查下我的阿里云的使用流量是否还在免费的范围内',
        DIV,
        '  • 12-26: 158.1 MiB',
        '  • 12-27: 149.8 MiB',
        '  • 12-28: 246.8 MiB',
        '  • 12-29: 93.4 MiB (截至 16:16)',
        '',
        '  按目前日均约 160 MiB (约 0.16 GiB/天) 的日常消耗，哪怕跑满一整月 30 天也才 ~5 GB / 月，远低于 20 GB',
        '  免费上限，放心使用！',
        '⣿ Reading file...',
        `└ Tip: Use /context to see what files are in the conversation.${' '.repeat(35)}↓ 9 lines`,
        DIV,
        '>',
        DIV,
        '  ● Swarm(Kata Portal Android App & Web UI Polish)  Done · 131 posts · alt+s board · alt+x dismiss',
        DIV,
        `-- INSERT -- esc to cancel${' '.repeat(W - 45)}Gemini Neon · xhigh`,
        '',
      ];
      const reg = detectAltScreenOverlayRegions(lines, 12, W, true);
      expect(reg.liveStatusHeaderRow).toBe(9);
      expect(reg.inlineBottomScrollRow).toBe(10);
      expect(reg.ephemeralBottomScrollDir).toBe('down');
      expect(reg.ephemeralBottomScrollCount).toBe(9);
      expect(reg.bottomChromeStart).toBe(9);

      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%159-inline', width: W, height: H, lines, cursorX: 2, cursorY: 12, alternateOn: true });
      const vp = s.renderViewport({ viewportRows: 35, wrapCols: 50, chromeMode: 'inline', overscanRows: 10 });
      expect(vp.remoteScrolledUp).toBe(true);
      expect(vp.lines.some((l) => /↓\s*9\s*lines/i.test(strip(l)))).toBe(false);
      expect(vp.lines.some((l) => strip(l).includes('Reading file...'))).toBe(true);
      expect(vp.lines.some((l) => strip(l).includes('Tip: Use /context'))).toBe(true);
    }

    // Case 2: Standalone `↓ 9 lines` row sandwiched between `└ Tip:` and composer top divider + mobile backfill eliminates blank void
    {
      const hist = Array.from(
        { length: 28 },
        (_, i) => `  • 12-${String(i + 1).padStart(2, '0')}: ${(120 + i * 3.5).toFixed(1)} MiB daily egress traffic check`
      );
      const makeFrame = (start: number, downLines: number) => [
        '> 帮我检查下我的阿里云的使用流量是否还在免费的范围内',
        DIV,
        ...hist.slice(start, start + 7),
        '⣿ Reading file...',
        '└ Tip: Use /context to see what files are in the conversation.',
        ...(downLines > 0 ? [`${' '.repeat(W - 10)}↓ ${downLines} lines`] : ['  • extra line']),
        DIV,
        '>',
        DIV,
        '  ● Swarm(Kata Portal Android App & Web UI Polish)  Done · 131 posts · alt+s board · alt+x dismiss',
        DIV,
        `-- INSERT -- esc to cancel${' '.repeat(W - 45)}Gemini Neon · xhigh`,
      ];

      const f0 = makeFrame(21, 9);
      const reg = detectAltScreenOverlayRegions(f0, 13, W, true);
      expect(reg.liveStatusHeaderRow).toBe(9);
      expect(reg.ephemeralGapRow).toBe(11);
      expect(reg.ephemeralBottomScrollDir).toBe('down');
      expect(reg.ephemeralBottomScrollCount).toBe(9);
      expect(reg.bodyEndExclusive).toBe(9);

      const s = new AltScrollStitcher();
      s.ingestFrame({ paneKey: 'local::%159-gap', width: W, height: H, lines: f0, cursorX: 2, cursorY: 13, alternateOn: true });
      const vp0 = s.renderViewport({ viewportRows: 35, wrapCols: 50, chromeMode: 'inline', overscanRows: 10 });
      expect(vp0.lines.some((l) => /↓\s*9\s*lines/i.test(strip(l)))).toBe(false);
      expect(vp0.cursorInViewport).toBe(true);
      expect(strip(vp0.lines[vp0.cursorViewportRow]).trimStart().startsWith('>')).toBe(true);

      // Simulate mobile upward backfill pulling older history into stitcher, then returning down
      for (const st of [18, 15, 12, 9, 6, 3, 0, 3, 6, 9, 12, 15, 18, 21]) {
        s.ingestFrame({
          paneKey: 'local::%159-gap',
          width: W,
          height: H,
          lines: makeFrame(st, 9 + (21 - st)),
          cursorX: 2,
          cursorY: 13,
          alternateOn: true,
        });
      }
      const vpFull = s.renderViewport({ viewportRows: 35, wrapCols: 50, chromeMode: 'inline', overscanRows: 10 });
      expect(vpFull.totalScrollableRows).toBeGreaterThanOrEqual(35);
      // Zero blank padding void between body and bottomChrome once backfilled
      const visibleSlice = vpFull.lines.slice(10, 45).map((l) => strip(l).trim());
      let maxBlankRun = 0;
      let curBlank = 0;
      for (const line of visibleSlice) {
        if (line.length === 0) {
          curBlank += 1;
          if (curBlank > maxBlankRun) maxBlankRun = curBlank;
        } else {
          curBlank = 0;
        }
      }
      expect(maxBlankRun).toBeLessThanOrEqual(2);
    }
  });

  it('tracks exact remoteDownScrollCount across deep non-overlapping scroll-to-bottom reset jumps', () => {
    const W = 100;
    const H = 18;
    const divider = '─'.repeat(W);
    const makeScrolledFrame = (startLine: number, downLines: number) => [
      ...Array.from({ length: 10 }, (_, idx) => `History line #${startLine + idx}`),
      ...(downLines > 0 ? [`↓ ${downLines} lines`] : ['']),
      divider,
      '> ',
      divider,
      '● Swarm(Test) Done',
      divider,
      '-- INSERT --',
      '',
    ];

    const s = new AltScrollStitcher();
    // Deeply scrolled up 480 lines
    s.ingestFrame({
      paneKey: 'local::%deep',
      width: W,
      height: H,
      lines: makeScrolledFrame(0, 480),
      cursorX: 2,
      cursorY: 12,
      alternateOn: true,
    });
    expect(s.isRemoteScrolledUp()).toBe(true);
    expect(s.getRemoteDownScrollCount()).toBe(480);
    expect(s.renderViewport({ viewportRows: 35, wrapCols: 50, chromeMode: 'inline' }).remoteDownScrollCount).toBe(480);

    // Non-overlapping jump down 240 lines (`outcome === 'reset'`): still tracks remaining 240 lines
    const mid = s.ingestFrame({
      paneKey: 'local::%deep',
      width: W,
      height: H,
      lines: makeScrolledFrame(240, 240),
      cursorX: 2,
      cursorY: 12,
      alternateOn: true,
    });
    expect(mid.outcome).toBe('reset');
    expect(s.isRemoteScrolledUp()).toBe(true);
    expect(s.getRemoteDownScrollCount()).toBe(240);

    // Final jump to true bottom (0 lines remaining)
    const bot = s.ingestFrame({
      paneKey: 'local::%deep',
      width: W,
      height: H,
      lines: makeScrolledFrame(480, 0),
      cursorX: 2,
      cursorY: 12,
      alternateOn: true,
    });
    expect(bot.outcome).toBe('reset');
    expect(s.getRemoteDownScrollCount()).toBe(0);
    expect(s.isRemoteScrolledUp()).toBe(false);
    expect(s.renderViewport({ viewportRows: 35, wrapCols: 50, chromeMode: 'inline' }).isAtLiveBottom).toBe(true);
  });
});
