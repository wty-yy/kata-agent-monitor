import { describe, expect, it } from 'vitest';
import {
  beginSelectionHandleDrag,
  compactInlineBoxRules,
  computeSelectionHandlePixels,
  computeXtermSelectionRange,
  extractTerminalSelectableSnapshot,
  isTerminalDividerLine,
  selectLogicalLineAtBufferRow,
  selectWordAtBufferCell,
  selectXtermCellRange,
} from '../../web/src/utils/terminal-clipboard.js';

type FakeRowSpec = string | { text: string; isWrapped?: boolean };

function isWideChar(ch: string): boolean {
  return /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/.test(ch);
}

function buildCells(text: string, cols: number): Array<{ ch: string; width: number }> {
  const cells: Array<{ ch: string; width: number }> = [];
  for (const ch of text) {
    const w = isWideChar(ch) ? 2 : 1;
    if (cells.length + w > cols) break;
    cells.push({ ch, width: w });
    if (w === 2) {
      cells.push({ ch: '', width: 0 });
    }
  }
  while (cells.length < cols) {
    cells.push({ ch: ' ', width: 1 });
  }
  return cells;
}

function fakeTerminal(
  rawLines: FakeRowSpec[],
  opts?: { viewportY?: number; baseY?: number; cursorY?: number; rows?: number; cols?: number },
) {
  const cols = opts?.cols ?? 213;
  const rows = opts?.rows ?? rawLines.length;
  const viewportY = opts?.viewportY ?? 0;
  const baseY = opts?.baseY ?? 0;
  const cursorY = opts?.cursorY ?? Math.max(0, rawLines.length - 1);
  const parsed = rawLines.map((spec) =>
    typeof spec === 'string'
      ? { text: spec, isWrapped: false, cells: buildCells(spec, cols) }
      : { text: spec.text, isWrapped: Boolean(spec.isWrapped), cells: buildCells(spec.text, cols) },
  );
  const selections: Array<{ col: number; row: number; length: number; text: string }> = [];

  const extractSelectedText = (startCol: number, startRow: number, length: number): string => {
    let remaining = length;
    let r = startRow;
    let c = startCol;
    let out = '';
    while (remaining > 0 && r < parsed.length) {
      const rowSpec = parsed[r];
      while (remaining > 0 && c < cols) {
        const cell = rowSpec.cells[c];
        if (cell.width > 0) {
          out += cell.ch;
        }
        c += 1;
        remaining -= 1;
      }
      if (remaining > 0) {
        if (!parsed[r + 1]?.isWrapped) out += '\n';
        r += 1;
        c = 0;
      }
    }
    return out;
  };

  const term = {
    rows,
    cols,
    selections,
    select: (col: number, row: number, length: number) => {
      selections.push({ col, row, length, text: extractSelectedText(col, row, length) });
    },
    buffer: {
      active: {
        length: parsed.length,
        viewportY,
        baseY,
        cursorY,
        getLine: (y: number) =>
          y >= 0 && y < parsed.length
            ? {
                isWrapped: parsed[y].isWrapped,
                getCell: (x: number) =>
                  x >= 0 && x < cols
                    ? {
                        getChars: () => parsed[y].cells[x].ch,
                        getWidth: () => parsed[y].cells[x].width,
                      }
                    : undefined,
                translateToString: (trimRight?: boolean) =>
                  trimRight ? parsed[y].text.trimEnd() : parsed[y].text,
              }
            : undefined,
      },
    },
  };
  return term as unknown as Parameters<typeof extractTerminalSelectableSnapshot>[0] & {
    selections: typeof selections;
  };
}

describe('mobile terminal select overlay compaction', () => {
  it('identifies pure decorative horizontal TUI dividers without matching real text/code', () => {
    expect(isTerminalDividerLine('─'.repeat(213))).toBe(true);
    expect(isTerminalDividerLine(`╭${'─'.repeat(180)}╮`)).toBe(true);
    expect(isTerminalDividerLine('  ==========  ')).toBe(true);
    expect(isTerminalDividerLine('  你看按这个节奏走可以吗？')).toBe(false);
    expect(isTerminalDividerLine('> ls --all')).toBe(false);
    expect(isTerminalDividerLine('---')).toBe(false);
  });

  it('compacts long Unicode box-drawing runs inside mixed lines while preserving ASCII flags/separators', () => {
    expect(compactInlineBoxRules(`── Swarm ${'─'.repeat(180)}`)).toBe('── Swarm ────');
    expect(compactInlineBoxRules('python train.py --lr 1e-4 -------------- ok')).toBe(
      'python train.py --lr 1e-4 -------------- ok',
    );
  });

  it('collapses 213-col TUI dividers and blank floods cleanly in extractTerminalSelectableSnapshot', () => {
    const rule = '─'.repeat(213);
    const term = fakeTerminal(
      [
        '  你看按这个节奏走可以吗？',
        '',
        '',
        '',
        rule,
        rule,
        '> ',
        rule,
        '  ● Swarm(Shadow) · 589 posts',
        rule,
      ],
      { viewportY: 0, baseY: 0, cursorY: 6, rows: 10 },
    );

    const snap = extractTerminalSelectableSnapshot(term, { preferBottom: true });
    expect(snap.preferBottom).toBe(true);
    // Dividers are marked isDivider with empty text (rendered as 1px hairlines, never wrapping!)
    const dividers = snap.lines.filter((l) => l.isDivider);
    expect(dividers.length).toBeGreaterThanOrEqual(2);
    expect(dividers.every((l) => l.text === '')).toBe(true);
    // Consecutive blank lines collapsed to at most 1
    let maxBlankRun = 0;
    let curBlankRun = 0;
    for (const l of snap.lines) {
      if (l.isEmpty) {
        curBlankRun += 1;
        maxBlankRun = Math.max(maxBlankRun, curBlankRun);
      } else {
        curBlankRun = 0;
      }
    }
    expect(maxBlankRun).toBeLessThanOrEqual(1);
    // screenText excludes decorative 213-char dividers
    expect(snap.screenText).not.toContain('─'.repeat(10));
    expect(snap.screenText).toContain('你看按这个节奏走可以吗？');
    expect(snap.screenText).toContain('Swarm(Shadow)');
  });
});

describe('direct in-place xterm touch selection', () => {
  it('computes normalized single-row and multi-row ranges regardless of drag direction', () => {
    const single = computeXtermSelectionRange({ row: 2, col: 10 }, { row: 2, col: 4 }, 80);
    expect(single).toEqual({
      startCol: 4,
      startRow: 2,
      length: 7,
      start: { row: 2, col: 4 },
      end: { row: 2, col: 10 },
    });

    const multi = computeXtermSelectionRange({ row: 5, col: 3 }, { row: 3, col: 70 }, 80);
    expect(multi.start).toEqual({ row: 3, col: 70 });
    expect(multi.end).toEqual({ row: 5, col: 3 });
    // (5 - 3) * 80 + (3 - 70) + 1 = 160 - 67 + 1 = 94
    expect(multi.length).toBe(94);
  });

  it('snaps wide 2-column CJK boundaries cleanly without splitting characters', () => {
    const term = fakeTerminal(['你好世界 ok'], { cols: 20, rows: 4 });
    // '你' = cols 0..1, '好' = cols 2..3, '世' = cols 4..5, '界' = cols 6..7
    // Passing trailing col 1 for start and leading col 4 for end should expand to cols 0..5 ('你好世')
    const endpoints = selectXtermCellRange(term, { row: 0, col: 1 }, { row: 0, col: 4 });
    expect(endpoints).toEqual({ start: { row: 0, col: 0 }, end: { row: 0, col: 5 } });
    expect(term.selections.at(-1)?.text).toBe('你好世');
  });

  it('selects ASCII tokens/paths, CJK runs, and nudges from nearby whitespace on long-press', () => {
    const term = fakeTerminal(
      [
        '  run /home/dev/workspace/app.ts  中文选字测试  ',
      ],
      { cols: 60, rows: 4 },
    );

    // Tap inside path '/home/dev/workspace/app.ts'
    const pathEp = selectWordAtBufferCell(term, 0, 12);
    expect(pathEp).not.toBeNull();
    expect(term.selections.at(-1)?.text).toBe('/home/dev/workspace/app.ts');

    // Tap inside CJK run '中文选字测试' (starts at col 34)
    const cjkEp = selectWordAtBufferCell(term, 0, 37);
    expect(cjkEp).not.toBeNull();
    expect(term.selections.at(-1)?.text).toBe('中文选字测试');

    // Tap on nearby leading space (col 0) nudges right to 'run'
    const nudgeEp = selectWordAtBufferCell(term, 0, 0);
    expect(nudgeEp).not.toBeNull();
    expect(term.selections.at(-1)?.text).toBe('run');
  });

  it('selects full wrapped logical lines and skips decorative dividers', () => {
    const rule = '─'.repeat(40);
    const fullRow0 = '  alpha-beta-gamma-delta-epsilon-zeta-01'; // exact 40 cols
    const term = fakeTerminal(
      [
        { text: fullRow0 },
        { text: 'continued-segment   ', isWrapped: true },
        { text: rule },
      ],
      { cols: 40, rows: 4 },
    );

    const wrappedEp = selectLogicalLineAtBufferRow(term, 1);
    expect(wrappedEp).toEqual({
      start: { row: 0, col: 2 },
      end: { row: 1, col: 16 },
    });
    expect(term.selections.at(-1)?.text).toBe(
      'alpha-beta-gamma-delta-epsilon-zeta-01continued-segment',
    );

    // Asking to select logical line on a pure divider row nudges to the real text line above
    const dividerFallback = selectLogicalLineAtBufferRow(term, 2);
    expect(dividerFallback?.start.row).toBe(0);
    expect(dividerFallback?.end.row).toBe(1);
  });

  it('computes accurate teardrop handle coordinates relative to wrapper and clamps bottom-row handles', () => {
    const term = fakeTerminal(
      Array.from({ length: 10 }, (_, i) => `line-${i} hello world`),
      { cols: 40, rows: 10, viewportY: 0 },
    );

    const mockScreen = {
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 400, height: 200 }),
    };
    const mockHost = {
      querySelector: () => mockScreen,
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 400, height: 200 }),
    } as unknown as HTMLElement;
    const mockWrapper = {
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 420, height: 220 }),
    } as unknown as HTMLElement;

    // cellW = 10, cellH = 20. Row 2 cols 7..11 ('hello')
    const mid = computeSelectionHandlePixels(mockHost, mockWrapper, term, {
      start: { row: 2, col: 7 },
      end: { row: 2, col: 11 },
    });
    expect(mid).toEqual({
      start: { x: 80, y: 80, visible: true },
      end: { x: 130, y: 80, visible: true },
    });

    // Bottom row (row 9): rawY = 20 + 10 * 20 = 220 === wrapper height -> clamped to 200 so teardrop stays visible
    const bottom = computeSelectionHandlePixels(mockHost, mockWrapper, term, {
      start: { row: 9, col: 0 },
      end: { row: 9, col: 4 },
    });
    expect(bottom?.start.visible).toBe(true);
    expect(bottom?.start.y).toBe(200);
    expect(bottom?.end.visible).toBe(true);
    expect(bottom?.end.y).toBe(200);

    // Handle drag offset captures finger-below-row delta so grabbing a teardrop causes zero row jump
    const drag = beginSelectionHandleDrag(
      mockHost,
      term,
      { start: { row: 2, col: 7 }, end: { row: 2, col: 11 } },
      'end',
      130,
      92, // 12px below row 2 bottom (row 2 center is 20 + 2.5*20 = 70 -> delta -22)
    );
    expect(drag.fixedEndpoint).toEqual({ row: 2, col: 7 });
    expect(drag.offsetY).toBe(-22);
  });
});
