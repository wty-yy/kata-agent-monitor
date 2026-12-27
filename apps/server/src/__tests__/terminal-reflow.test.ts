import { describe, expect, it } from 'vitest';
import {
  adaptAnsiLineToCols,
  adaptAnsiLinesToCols,
  computeRestoredSelectionRange,
  extractReflowAwareSelection,
  getCharDisplayWidth,
  inferTerminalCursorStyle,
  propagateCrossLineSgr,
  resolveVisualCellToLogical,
  sliceAltScreenViewportRows,
  type ReflowSelectionBuffer,
  type ReflowSelectionBufferLine,
} from '@agent-monitor/shared';

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9:;<=>?]*[ -/]*[@-~]/g, '');
}

/**
 * Minimal cell-accurate mock of xterm.js `BufferLine` + `IBuffer` for testing selection extraction:
 * written characters (including explicit `' '` spaces) occupy cells; unwritten columns past the
 * end of the written string remain empty and are trimmed when `trimRight = true`.
 */
function createMockTerminalBuffer(
  rows: Array<{ text: string; isWrapped?: boolean }>,
  cols: number,
): ReflowSelectionBuffer {
  const lines: ReflowSelectionBufferLine[] = rows.map((row) => {
    const plain = stripAnsi(row.text);
    // Build cell array matching xterm.js cell layout (width-2 chars occupy [ch, null])
    const cells: Array<string | null | undefined> = new Array(cols).fill(undefined);
    let col = 0;
    for (const ch of plain) {
      const w = getCharDisplayWidth(ch.codePointAt(0)!);
      if (w === 0) continue;
      if (col + w > cols) break;
      cells[col] = ch;
      if (w === 2) {
        cells[col + 1] = null; // continuation cell
      }
      col += w;
    }
    const writtenCols = col;
    return {
      isWrapped: Boolean(row.isWrapped),
      translateToString(trimRight = false, startColumn = 0, endColumn = cols): string {
        const limit = trimRight ? Math.min(endColumn, writtenCols) : Math.min(endColumn, cols);
        let out = '';
        let c = Math.max(0, startColumn);
        while (c < limit) {
          const val = cells[c];
          if (val === null) {
            c += 1;
            continue;
          }
          if (val === undefined) {
            out += ' ';
            c += 1;
          } else {
            out += val;
            const w = getCharDisplayWidth(val.codePointAt(0)!);
            c += w || 1;
          }
        }
        return out;
      },
    };
  });

  return {
    length: lines.length,
    getLine: (y: number) => (y >= 0 && y < lines.length ? lines[y] : undefined),
  };
}

describe('ANSI-aware terminal viewport reflow', () => {
  it('computes display widths for ASCII, CJK, emoji, and combining marks', () => {
    expect(getCharDisplayWidth('A'.codePointAt(0)!)).toBe(1);
    expect(getCharDisplayWidth('─'.codePointAt(0)!)).toBe(1);
    expect(getCharDisplayWidth('中'.codePointAt(0)!)).toBe(2);
    expect(getCharDisplayWidth('，'.codePointAt(0)!)).toBe(2);
    expect(getCharDisplayWidth('🐋'.codePointAt(0)!)).toBe(2);
    expect(getCharDisplayWidth(0x0301)).toBe(0);
  });

  it('clamps wide horizontal rule lines cleanly to targetCols without double-wrapping', () => {
    const rule = `\x1b[90m${'─'.repeat(213)}\x1b[0m`;
    const res = adaptAnsiLineToCols(rule, 120);
    expect(res.rowOffsets).toEqual([0]);
    const stripped = res.text.replace(/\x1b\[[0-9;]*m/g, '');
    expect(stripped).toBe('─'.repeat(120));
  });

  it('compresses wide interior padding in right-aligned TUI footers onto a single line', () => {
    const left = '\x1b[36m-- INSERT --\x1b[0m  ? for shortcuts';
    const right = '\x1b[90mGemini 4 Neon · xhigh\x1b[0m';
    const footer = `${left}${' '.repeat(140)}${right}`;
    const res = adaptAnsiLineToCols(footer, 100);
    expect(res.rowOffsets).toEqual([0]);
    const plain = res.text.replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain.length).toBe(100);
    expect(plain.startsWith('-- INSERT --  ? for shortcuts')).toBe(true);
    expect(plain.endsWith('Gemini 4 Neon · xhigh')).toBe(true);
  });

  it('wraps long CJK + ASCII prose lines accurately and tracks cursor & row mapping', () => {
    const lines = [
      '短标题',
      // 30 ASCII chars + 20 CJK chars (40 cols) = 70 cols -> at 40 cols wraps into 2 visual rows
      `${'a'.repeat(30)}${'中'.repeat(20)}`,
      '> ',
    ];
    const adapted = adaptAnsiLinesToCols(lines, 40, 2, 2);
    expect(adapted.totalVisualRows).toBe(4); // 1 + 2 + 1
    expect(adapted.cursorVisualRow).toBe(3);
    expect(adapted.cursorVisualCol).toBe(2);
    expect(adapted.visualRowMap).toEqual([
      { logicalLine: 0, colOffset: 0 },
      { logicalLine: 1, colOffset: 0 },
      { logicalLine: 1, colOffset: 40, softWrapped: true },
      { logicalLine: 2, colOffset: 0 },
    ]);
  });

  it('handles CJK boundary wrap when a 2-cell char starts at targetCols - 1', () => {
    // 39 'a' + '中' (width 2 -> 39+2=41 > 40, so '中' moves to next row starting at logicalCol 39!)
    const line = `${'a'.repeat(39)}中b`;
    const res = adaptAnsiLineToCols(line, 40);
    expect(res.rowOffsets).toEqual([0, 39]);
  });

  it('trims trailing blank padding so padded tmux lines never create phantom wrapped rows', () => {
    const padded = `hello world${' '.repeat(200)}\x1b[0m`;
    const res = adaptAnsiLineToCols(padded, 80);
    expect(res.rowOffsets).toEqual([0]);
    expect(res.text).toBe('hello world\x1b[0m');
  });

  it('re-lays out wide agy box-drawing tables with laser-aligned │/┼, continuation merging, and exact cursor row', () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
    const barCols = (plain: string) => {
      const cols: number[] = [];
      let col = 0;
      for (const ch of plain) {
        if (ch === '│' || ch === '┼') cols.push(col);
        col += getCharDisplayWidth(ch.codePointAt(0)!);
      }
      return cols;
    };

    const lines = [
      '   #  │ 文件（MP4 + GIF）                                                                          │ 对齐前 Y_mean │ MP4（1080×1080）',
      '  ────┼────────────────────────────────────────────────────────────────────────────────────────────┼───────────────┼──────────────────',
      '   01 │ ~/workspace/demo-media/exports/04_1x1_closeup/brightness_aligned/sample_01/01_平地高速     │         108.2 │          4.32 MB',
      '      │ 奔跑_1x1.mp4 / gif                                                                         │               │                 ',
      '   02 │ ~/workspace/demo-media/exports/04_1x1_closeup/brightness_aligned/sample_02/02_上下台阶     │         123.3 │          4.55 MB',
      '      │ _1x1.mp4 / gif (参考原版)                                                                  │               │                 ',
      '',
      '─'.repeat(160),
      '> ',
      '─'.repeat(160),
    ];

    const adapted = adaptAnsiLinesToCols(lines, 90, 8, 2);
    const tableLines = adapted.lines.filter((l) => /[│┼]/.test(strip(l))).map(strip);
    expect(tableLines.length).toBeGreaterThanOrEqual(5);

    const expectedCols = barCols(tableLines[0]);
    expect(expectedCols.length).toBe(3);
    for (const row of tableLines) {
      expect(barCols(row)).toEqual(expectedCols);
      let w = 0;
      for (const ch of row) w += getCharDisplayWidth(ch.codePointAt(0)!);
      expect(w).toBeLessThanOrEqual(90);
    }

    // Continuation lines merged cleanly without broken stubs
    expect(tableLines.join('\n')).toContain('01_平地高速');
    expect(tableLines.join('\n')).toContain('4.32 MB');

    // Cursor lands on the exact `> ` prompt line below the reflowed table
    expect(strip(adapted.lines[adapted.cursorVisualRow])).toBe('> ');
    expect(adapted.cursorVisualCol).toBe(2);
  });

  it('re-lays out scrolled headerless agy tables where continuation rows have empty edge cells', () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
    const barCols = (plain: string) => {
      const cols: number[] = [];
      let col = 0;
      for (const ch of plain) {
        if (ch === '│') cols.push(col);
        col += getCharDisplayWidth(ch.codePointAt(0)!);
      }
      return cols;
    };

    const lines = [
      '     │ 2s                     │                 │                │              │           │',
      '   3 │ issue03_lab_stairs_hes │ dataset_2026122 │ 266.0–300.0s   │ 268.0–294.0s │ 177.9 MiB │ valid=True',
      '     │ itation_266_300s       │ 0_135813        │                │              │           │',
      '   4 │ issue04_router_compare │ dataset_2026122 │ 475.0–542.0s   │ 475.0–538.0s │ 336.0 MiB │ valid=True',
      '     │ _and_lab_stairs_475_54 │ 0_135813        │                │              │           │',
      '     │ 2s                     │                 │                │              │           │',
    ];

    const adapted = adaptAnsiLinesToCols(lines, 90, 0, 0);
    const plainRows = adapted.lines.map(strip);
    const expectedCols = barCols(plainRows[0]);
    expect(expectedCols.length).toBe(6);
    for (const row of plainRows) {
      expect(barCols(row)).toEqual(expectedCols);
      let w = 0;
      for (const ch of row) w += getCharDisplayWidth(ch.codePointAt(0)!);
      expect(w).toBeLessThanOrEqual(90);
    }
  });

  it('supports outer-bordered box-drawing tables and does not misclassify blockquotes as tables', () => {
    const strip = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
    const lines = [
      '  │ 补充：这是一段普通的引用文本，即使超过视口宽度也不应被误识别成表格导致丢字或错列。',
      '  ┌──────────┬─────────────────────────────────────────────────────────────────────────────┐',
      '  │ 服务     │ 说明                                                                        │',
      '  ├──────────┼─────────────────────────────────────────────────────────────────────────────┤',
      '  │ monitor  │ 支持多主机 tmux 对话监控、自动换行表格对齐与快捷剪贴板图片粘贴              │',
      '  └──────────┴─────────────────────────────────────────────────────────────────────────────┘',
    ];

    const adapted = adaptAnsiLinesToCols(lines, 60, 0, 0);
    const plainRows = adapted.lines.map(strip);
    // Blockquote wrapped naturally without inserting bogus table columns
    expect(plainRows[0].startsWith('  │ 补充：')).toBe(true);
    // Outer-bordered table has aligned top, middle, and bottom borders within 60 cols
    const top = plainRows.find((r) => r.includes('┌'))!;
    const mid = plainRows.find((r) => r.includes('├'))!;
    const bot = plainRows.find((r) => r.includes('└'))!;
    expect(top.length).toBeLessThanOrEqual(60);
    expect(top.length).toBe(mid.length);
    expect(mid.length).toBe(bot.length);
    expect(top.indexOf('┬')).toBe(mid.indexOf('┼'));
    expect(mid.indexOf('┼')).toBe(bot.indexOf('┴'));
  });

  it('keeps pure right-aligned status bars on 1 single flush-right line without an extra blank row', () => {
    const rightText = 'Gemini 4 Neon · xhigh · 2 subagent(s)';
    const footer = `${' '.repeat(175)}\x1b[90m${rightText}\x1b[0m`;
    const res = adaptAnsiLineToCols(footer, 115);
    expect(res.lines.length).toBe(1);
    expect(res.rowOffsets).toEqual([0]);
    const plain = res.lines[0].replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain.length).toBe(115);
    expect(plain.endsWith(rightText)).toBe(true);
    expect(plain.trim()).toBe(rightText);
  });

  it('infers cursor style dynamically from INSERT / REPLACE / NORMAL mode status indicators', () => {
    expect(
      inferTerminalCursorStyle([
        '────────',
        '> ',
        '\x1b[36m-- INSERT --\x1b[0m ? for shortcuts    Gemini Neon · xhigh',
      ]),
    ).toBe('bar');

    expect(
      inferTerminalCursorStyle([
        '────────',
        '> i',
        '                             Gemini 4 Neon · xhigh · 2 subagent(s)',
      ]),
    ).toBe('block');

    expect(inferTerminalCursorStyle(['-- NORMAL --'])).toBe('block');
    expect(inferTerminalCursorStyle(['-- VISUAL --'])).toBe('block');
    expect(inferTerminalCursorStyle(['-- REPLACE --'])).toBe('underline');
    expect(inferTerminalCursorStyle([' INSERT  file.ts'])).toBe('bar');
  });

  describe('reflow-aware selection copy (preserves logical lines across zoom wraps)', () => {
    it('rejoins zoomed-font soft-wrapped command paths without inserting spurious newlines', () => {
      const logicalLines = [
        '      CUDA_VISIBLE_DEVICES=5 ./g1_rl_lab.sh --play \\',
        '        --task g1-climb-high-down-inherit-smp-expert \\',
        '        --checkpoint logs/rsl_rl/g1_climb_high_down_inherit/smp_expert/2026-12-21_18-12-15_climb_high_down_v1.1.1_smp_2hand_noarmfling_upright_n6144_cuda5_resume9500_seed42_20261221_1811/model_11500.pt \\',
        '        --viz rerun --rerun_web_port 10786 --rerun_grpc_port 10787',
      ];

      const adapted = adaptAnsiLinesToCols(logicalLines, 170, 3, 0);
      // Logical line 2 wrapped into visual rows 2 and 3 ("..._seed" + "42_20261221_1811/model_11500.pt \")
      expect(adapted.lines.length).toBe(5);
      expect(stripAnsi(adapted.lines[2]).endsWith('_resume9500_seed')).toBe(true);
      expect(stripAnsi(adapted.lines[3])).toBe('42_20261221_1811/model_11500.pt \\');
      expect(adapted.visualRowMap[3].softWrapped).toBe(true);
      expect(adapted.visualRowMap[4].softWrapped).toBeUndefined();

      const buf = createMockTerminalBuffer(
        adapted.lines.map((text) => ({ text })),
        170,
      );

      // Select entire multi-line command block (starting at col 6 of row 0 through end of row 4)
      const copied = extractReflowAwareSelection(
        buf,
        { start: { x: 6, y: 0 }, end: { x: 66, y: 4 } },
        adapted.visualRowMap,
      );
      expect(copied).toBe(
        [
          'CUDA_VISIBLE_DEVICES=5 ./g1_rl_lab.sh --play \\',
          '        --task g1-climb-high-down-inherit-smp-expert \\',
          '        --checkpoint logs/rsl_rl/g1_climb_high_down_inherit/smp_expert/2026-12-21_18-12-15_climb_high_down_v1.1.1_smp_2hand_noarmfling_upright_n6144_cuda5_resume9500_seed42_20261221_1811/model_11500.pt \\',
          '        --viz rerun --rerun_web_port 10786 --rerun_grpc_port 10787',
        ].join('\n'),
      );

      // Partial selection spanning only the wrapped checkpoint path
      const partialPath = extractReflowAwareSelection(
        buf,
        { start: { x: 21, y: 2 }, end: { x: 31, y: 3 } },
        adapted.visualRowMap,
      );
      expect(partialPath).toBe(
        'logs/rsl_rl/g1_climb_high_down_inherit/smp_expert/2026-12-21_18-12-15_climb_high_down_v1.1.1_smp_2hand_noarmfling_upright_n6144_cuda5_resume9500_seed42_20261221_1811/model_11500.pt',
      );
    });

    it('preserves real spaces at wrap boundaries and avoids phantom spaces on CJK early wraps', () => {
      // 1) Space right at col 39 (last cell of 40-col row) followed by "value"
      const spaceBoundaryLine = `${'a'.repeat(39)} value_after_space`;
      // 2) CJK 2-col char wrapping 1 col early at col 39
      const cjkBoundaryLine = `${'b'.repeat(39)}中文路径/model.pt`;
      // 3) Very long line wrapping across 3 visual rows
      const threeRowLine = `${'x'.repeat(40)}${'y'.repeat(40)}${'z'.repeat(12)}`;

      const adapted = adaptAnsiLinesToCols(
        [spaceBoundaryLine, cjkBoundaryLine, threeRowLine],
        40,
        0,
        0,
      );
      expect(adapted.lines.length).toBe(7); // 2 + 2 + 3

      const buf = createMockTerminalBuffer(
        adapted.lines.map((text) => ({ text })),
        40,
      );

      expect(
        extractReflowAwareSelection(
          buf,
          { start: { x: 0, y: 0 }, end: { x: 17, y: 1 } },
          adapted.visualRowMap,
        ),
      ).toBe(spaceBoundaryLine);

      expect(
        extractReflowAwareSelection(
          buf,
          { start: { x: 0, y: 2 }, end: { x: 20, y: 3 } },
          adapted.visualRowMap,
        ),
      ).toBe(cjkBoundaryLine);

      expect(
        extractReflowAwareSelection(
          buf,
          { start: { x: 10, y: 4 }, end: { x: 6, y: 6 } },
          adapted.visualRowMap,
        ),
      ).toBe(`${'x'.repeat(30)}${'y'.repeat(40)}${'z'.repeat(6)}`);
    });

    it('keeps real newlines between reflowed box-drawing table rows instead of mashing columns', () => {
      const tableLines = [
        '  ┌──────┬──────────────────────────────────────────────────────────────────────────────┐',
        '  │ 名称 │ 说明                                                                         │',
        '  ├──────┼──────────────────────────────────────────────────────────────────────────────┤',
        '  │ g1   │ 支持多主机监控并自动在缩放时对齐表格与保持复制时不插入多余的换行符           │',
        '  └──────┴──────────────────────────────────────────────────────────────────────────────┘',
      ];
      const adapted = adaptAnsiLinesToCols(tableLines, 50, 0, 0);
      expect(adapted.visualRowMap.every((m) => !m.softWrapped)).toBe(true);

      const buf = createMockTerminalBuffer(
        adapted.lines.map((text) => ({ text })),
        50,
      );
      const copied = extractReflowAwareSelection(
        buf,
        { start: { x: 0, y: 0 }, end: { x: 50, y: adapted.lines.length - 1 } },
        adapted.visualRowMap,
      );
      expect(copied.split('\n').length).toBe(adapted.lines.length);
    });

    it('stays aligned when an earlier buffer row has an unexpected xterm-native wrap and preserves column selection', () => {
      const logicalLines = ['intro', `${'m'.repeat(30)}${'n'.repeat(15)}`];
      const adapted = adaptAnsiLinesToCols(logicalLines, 30, 0, 0);
      expect(adapted.lines.length).toBe(3);

      // Simulate an unexpected xterm-native wrap right after visual row 0
      const buf = createMockTerminalBuffer(
        [
          { text: adapted.lines[0], isWrapped: false },
          { text: 'extra', isWrapped: true },
          { text: adapted.lines[1], isWrapped: false },
          { text: adapted.lines[2], isWrapped: false },
        ],
        30,
      );

      // Visual rows 1 and 2 live at buffer rows 2 and 3; should still rejoin seamlessly
      expect(
        extractReflowAwareSelection(
          buf,
          { start: { x: 0, y: 2 }, end: { x: 15, y: 3 } },
          adapted.visualRowMap,
        ),
      ).toBe(`${'m'.repeat(30)}${'n'.repeat(15)}`);

      // Simulate Alt+Drag rectangular column selection [5..10) on buffer rows 2..3
      const colFallback = 'mmmmm\nnnnnn';
      expect(
        extractReflowAwareSelection(
          buf,
          { start: { x: 5, y: 2 }, end: { x: 10, y: 3 } },
          adapted.visualRowMap,
          colFallback,
        ),
      ).toBe(colFallback);
    });
  });

  describe('selection stability across full-frame \\x1b[3J redraws', () => {
    it('keeps selection locked on the exact row when live timer ticks instead of jumping up by baseY', () => {
      const cols = 80;
      const lines = [
        'table row 1',
        'table row 2',
        '明天 10:00 CST 我这边定时提醒会准时响起',
        '> ',
        '• Agent(worker: shadow-trainer-2) 299h54m51s',
      ];
      const buf = createMockTerminalBuffer(
        lines.map((text) => ({ text })),
        cols,
      );

      // Selected row 2 ("明天 10:00 CST...") before a `\x1b[3J` rewrite
      const restored = computeRestoredSelectionRange(
        { start: { x: 0, y: 2 }, end: { x: 16, y: 2 } },
        cols,
        lines.length,
        '明天 10:00 CST 我这边定时提醒会准时响起',
        0,
        buf,
        cols,
        lines.length,
      );
      expect(restored).toEqual({ startCol: 0, startRow: 2, length: 16 });

      // Even if the user selected the ticking timer line itself (row 4 changed from 50s -> 51s),
      // it stays pinned at row 4 instead of shifting upward
      const restoredTimer = computeRestoredSelectionRange(
        { start: { x: 2, y: 4 }, end: { x: 44, y: 4 } },
        cols,
        lines.length,
        '• Agent(worker: shadow-trainer-2) 299h54m50s',
        0,
        buf,
        cols,
        lines.length,
      );
      expect(restoredTimer).toEqual({ startCol: 2, startRow: 4, length: 42 });
    });

    it('tracks multi-line selections cleanly when new output shifts rows and invalidates on column resize', () => {
      const cols = 80;
      const nextLines = [
        'line scrolled up',
        '  --task g1-climb-high \\',
        '  --checkpoint model_11500.pt \\',
        '  --viz rerun',
        'new footer line 1',
        'new footer line 2',
      ];
      const buf = createMockTerminalBuffer(
        nextLines.map((text) => ({ text })),
        cols,
      );

      // Previously at rows 3..5, shifted up by 2 rows to 1..3
      const tracked = computeRestoredSelectionRange(
        { start: { x: 2, y: 3 }, end: { x: 13, y: 5 } },
        cols,
        nextLines.length,
        '--task g1-climb-high \\',
        0,
        buf,
        cols,
        nextLines.length,
      );
      expect(tracked).toEqual({
        startCol: 2,
        startRow: 1,
        length: 2 * cols + (13 - 2),
      });

      // Column width changed (e.g. font zoom / fullscreen toggle) -> returns null so stale selection clears cleanly
      expect(
        computeRestoredSelectionRange(
          { start: { x: 2, y: 1 }, end: { x: 13, y: 3 } },
          80,
          nextLines.length,
          '--task g1-climb-high \\',
          0,
          buf,
          100,
          nextLines.length,
        ),
      ).toBeNull();
    });
  });

  describe('mobile narrow-viewport wrapping & Vim status footer handling', () => {
    it('keeps agy -- INSERT -- status footer on 1 line at 50 cols and splits cleanly at 40 cols without blank spacer rows', () => {
      const footer =
        '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m' +
        ' '.repeat(145) +
        '\x1b[2mGemini Neon · xhigh';

      // 50 cols: 28 + 2 + 19 = 49 <= 50 -> fits on 1 single crisp line
      const at50 = adaptAnsiLineToCols(footer, 50);
      expect(at50.lines).toHaveLength(1);
      const plain50 = stripAnsi(at50.lines[0]);
      expect(plain50).toContain('-- INSERT -- ? for shortcuts');
      expect(plain50).toContain('Gemini Neon · xhigh');
      expect(plain50.length).toBeLessThanOrEqual(50);

      // 40 cols (zoomed phone or smaller screen): splits cleanly at the wide gap into 2 non-empty lines
      const at40 = adaptAnsiLineToCols(footer, 40);
      expect(at40.lines).toHaveLength(2);
      expect(stripAnsi(at40.lines[0])).toBe('-- INSERT -- ? for shortcuts');
      expect(stripAnsi(at40.lines[1])).toBe('Gemini Neon · xhigh');
      expect(at40.lines.every((l) => stripAnsi(l).trim().length > 0)).toBe(true);
    });

    it('strips leading alignment padding on narrow right-aligned footers instead of producing blank lines', () => {
      const rightOnlyFooter =
        ' '.repeat(80) + '\x1b[2mGemini Neon · xhigh · 2 subagent(s) · 3 task(s)\x1b[0m';
      const at36 = adaptAnsiLineToCols(rightOnlyFooter, 36);
      expect(at36.lines.length).toBe(2);
      expect(stripAnsi(at36.lines[0]).trim()).toBe('Gemini Neon · xhigh · 2 subagent(s)');
      expect(stripAnsi(at36.lines[1]).trim()).toBe('· 3 task(s)');
    });

    it('wraps 213-col CJK/English mobile output to 46 cols while clamping dividers and mapping cursor accurately', () => {
      const lines = [
        '已升级手机端操作，支持在终端（单窗格与整窗 PTY）和飞书对话中直接上传图片，自动兼容 HEIC/AVIF 并在本地压缩。',
        '─'.repeat(213),
        '> 你好',
        '─'.repeat(213),
        '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m' +
          ' '.repeat(145) +
          '\x1b[2mGemini Neon · xhigh',
      ];
      const adapted = adaptAnsiLinesToCols(lines, 46, 2, 6);
      // Every output line must fit within 46 display columns (zero horizontal overflow)
      for (const ln of adapted.lines) {
        const plain = stripAnsi(ln);
        // Count display width (CJK = 2, ASCII = 1)
        let w = 0;
        for (const ch of plain) {
          const cp = ch.codePointAt(0) ?? 0;
          w += cp > 0x2e80 ? 2 : 1;
        }
        expect(w).toBeLessThanOrEqual(46);
      }
      // Cursor stays on the `> 你好` row at col 6
      expect(stripAnsi(adapted.lines[adapted.cursorVisualRow])).toBe('> 你好');
      expect(adapted.cursorVisualCol).toBe(6);
      // Vim INSERT status remains visible in the final rows
      const tailText = adapted.lines.slice(-2).map(stripAnsi).join(' ');
      expect(tailText).toContain('-- INSERT --');
      expect(tailText).toContain('Gemini Neon · xhigh');
      // Cursor style inference detects INSERT bar & VISUAL LINE block
      expect(inferTerminalCursorStyle(lines)).toBe('bar');
      expect(inferTerminalCursorStyle(['hello', '-- VISUAL LINE -- ? for shortcuts'])).toBe('block');
      expect(inferTerminalCursorStyle(['hello', '-- REPLACE --'])).toBe('underline');
    });

    it('preserves ISO-8613-3 colon-separated SGR ANSI codes without leaking parameter text into visible width', () => {
      const colonColored =
        '\x1b[38:5:199m❐ holomotion\x1b[0m \x1b[38:5:232;48:5:236m 1 agy \x1b[0m \x1b[38:2::255:128:0m10:09\x1b[0m';
      const res = adaptAnsiLineToCols(colonColored, 40);
      expect(res.lines.length).toBe(1);
      const plain = stripAnsi(res.lines[0]);
      expect(plain).toBe('❐ holomotion  1 agy  10:09');
      expect(plain).not.toContain('5:199m');
      expect(plain).not.toContain('48:5:236m');
      expect(plain).not.toContain('38:2::');
    });

    it('slices oversized desktop alt-screen frames bottom-anchored (and cursor-aware) with exact visualRowMap offsets', () => {
      const lines = Array.from({ length: 64 }, (_, i) => `row-${i}`);
      const existingMap = lines.map((_, i) => ({
        logicalLine: Math.floor(i / 2),
        colOffset: i % 2 === 0 ? 0 : 120,
        softWrapped: i % 2 === 1,
      }));

      // Bottom-anchored TUI (cursor at row 60 in a 46-row viewport) -> shows rows 18..63 with zero overflow
      const bottomAnchored = sliceAltScreenViewportRows(lines, 46, 60, existingMap);
      expect(bottomAnchored.sliceStart).toBe(18);
      expect(bottomAnchored.maxBottomOffset).toBe(18);
      expect(bottomAnchored.lines.length).toBe(46);
      expect(bottomAnchored.lines[0]).toBe('row-18');
      expect(bottomAnchored.lines[45]).toBe('row-63');
      expect(bottomAnchored.cursorViewportRow).toBe(42);
      expect(bottomAnchored.cursorInViewport).toBe(true);
      expect(bottomAnchored.visualRowMap?.[0]).toEqual(existingMap[18]);
      expect(bottomAnchored.visualRowMap?.[45]).toEqual(existingMap[63]);

      // Scrolled up by 10 rows (bottomOffsetRows = 10) -> preserves reading position & hides off-viewport cursor
      const scrolledUp = sliceAltScreenViewportRows(lines, 46, 60, existingMap, 10);
      expect(scrolledUp.sliceStart).toBe(8);
      expect(scrolledUp.maxBottomOffset).toBe(18);
      expect(scrolledUp.lines.length).toBe(46);
      expect(scrolledUp.lines[0]).toBe('row-8');
      expect(scrolledUp.lines[45]).toBe('row-53');
      expect(scrolledUp.cursorInViewport).toBe(false);
      expect(scrolledUp.visualRowMap?.[0]).toEqual(existingMap[8]);
      expect(scrolledUp.visualRowMap?.[45]).toEqual(existingMap[53]);

      // Scrolled past top edge -> clamps cleanly to sliceStart = 0 without pulling back to bottom cursor
      const clampedTop = sliceAltScreenViewportRows(lines, 46, 60, existingMap, 999);
      expect(clampedTop.sliceStart).toBe(0);
      expect(clampedTop.lines[0]).toBe('row-0');
      expect(clampedTop.lines[45]).toBe('row-45');
      expect(clampedTop.cursorInViewport).toBe(false);

      // Top-anchored cursor (e.g. vim at line 4) -> shifts window up so cursor stays visible
      const topCursor = sliceAltScreenViewportRows(lines, 46, 4, null);
      expect(topCursor.sliceStart).toBe(2);
      expect(topCursor.lines.length).toBe(46);
      expect(topCursor.lines[0]).toBe('row-2');
      expect(topCursor.cursorViewportRow).toBe(2);
      expect(topCursor.cursorInViewport).toBe(true);
      // Synthesizes 1:1 logicalLine map when no horizontal reflow map existed
      expect(topCursor.visualRowMap?.[0]).toEqual({ logicalLine: 2, colOffset: 0 });
      expect(topCursor.visualRowMap?.[45]).toEqual({ logicalLine: 47, colOffset: 0 });

      // Short pane (21 rows in 46-row viewport) -> untouched
      const shortPane = sliceAltScreenViewportRows(lines.slice(0, 21), 46, 18, null);
      expect(shortPane.sliceStart).toBe(0);
      expect(shortPane.maxBottomOffset).toBe(0);
      expect(shortPane.lines.length).toBe(21);
      expect(shortPane.cursorViewportRow).toBe(18);
      expect(shortPane.cursorInViewport).toBe(true);
      expect(shortPane.visualRowMap).toBeNull();
    });
  });

  describe('composer soft-wrap unwrapping & segment cursor/click mapping (213 -> 171)', () => {
    function displayWidth(s: string): number {
      let w = 0;
      for (const ch of stripAnsi(s)) {
        w += getCharDisplayWidth(ch.codePointAt(0)!);
      }
      return w;
    }

    it('continuously re-wraps CJK composer input (213 -> 171) into 2 visual rows with exact cursor, click segments, and copy-paste', () => {
      const PANE_W = 213;
      const WRAP_COLS = 171;
      const DIV = `\x1b[90m${'─'.repeat(PANE_W)}\x1b[39m`;

      // Construct exact 212-col raw composer row 0 ending in `中` (212 = 213 - 1 slack for next 2-col CJK char `英`)
      const prefix = '\x1b[94m>\x1b[39m 这个APP首页'; // 2 + 11 = 13 cols
      const suffix = '这些删了，上下紧凑一些最好用户打开不用滚轮条，中'; // 24 CJK chars = 48 cols
      // Remaining middle filler: 212 - 13 - 48 = 151 cols -> 75 CJK chars (150) + 'A' (1) = 151 cols!
      const filler = `${'测'.repeat(75)}A`;
      const rawR0 = `${prefix}${filler}${suffix}`;
      expect(displayWidth(rawR0)).toBe(212);
      const rawR1 = '  英文'; // 2-space continuation indent + `英文` (cols 2..5, cursor end at col 6)

      const frameLines = [
        '  assistant reply above composer',
        DIV, // logicalLine 1
        rawR0, // logicalLine 2
        rawR1, // logicalLine 3
        DIV, // logicalLine 4
        '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m', // logicalLine 5
      ];

      // Cursor at end of `  英文` -> logicalLine 3, logicalCol 6
      const adapted = adaptAnsiLinesToCols(frameLines, WRAP_COLS, 3, 6, { sourceWidth: PANE_W });
      // Also verify automatic sourceWidth inference from enclosing 213-col dividers (4-arg call)
      const adaptedInferred = adaptAnsiLinesToCols(frameLines, WRAP_COLS, 3, 6);
      expect(adaptedInferred.lines).toEqual(adapted.lines);
      expect(adaptedInferred.cursorVisualRow).toBe(adapted.cursorVisualRow);
      expect(adaptedInferred.cursorVisualCol).toBe(adapted.cursorVisualCol);

      // Total visual rows: 1 body + 1 topDiv + 2 composer rows (NOT 3!) + 1 botDiv + 1 footer = 6
      expect(adapted.lines).toHaveLength(6);
      const row0Plain = stripAnsi(adapted.lines[2]);
      const row1Plain = stripAnsi(adapted.lines[3]);

      // Visual row 0 fills up to WRAP_COLS (170 or 171), visual row 1 ends continuously with `...中英文`!
      expect(displayWidth(row0Plain)).toBeGreaterThanOrEqual(WRAP_COLS - 1);
      expect(displayWidth(row0Plain)).toBeLessThanOrEqual(WRAP_COLS);
      expect(row1Plain).toContain('上下紧凑一些最好用户打开不用滚轮条，中英文');
      expect(row1Plain.endsWith('中英文')).toBe(true);
      expect(adapted.visualRowMap[3].softWrapped).toBe(true);

      // Cursor at (3, 6) lands on visual row 3 directly after `英文`!
      const row1Width = displayWidth(row1Plain);
      expect(adapted.cursorVisualRow).toBe(3);
      expect(adapted.cursorVisualCol).toBe(row1Width);

      // Cursor on `英` (3, 2), `文` (3, 4), and `中` (2, 210)
      const cYing = adaptAnsiLinesToCols(frameLines, WRAP_COLS, 3, 2, { sourceWidth: PANE_W });
      expect(cYing.cursorVisualRow).toBe(3);
      expect(cYing.cursorVisualCol).toBe(row1Width - 4);

      const cWen = adaptAnsiLinesToCols(frameLines, WRAP_COLS, 3, 4, { sourceWidth: PANE_W });
      expect(cWen.cursorVisualRow).toBe(3);
      expect(cWen.cursorVisualCol).toBe(row1Width - 2);

      const cZhong = adaptAnsiLinesToCols(frameLines, WRAP_COLS, 2, 210, { sourceWidth: PANE_W });
      expect(cZhong.cursorVisualRow).toBe(3);
      expect(cZhong.cursorVisualCol).toBe(row1Width - 6);

      // Mouse click resolution via `resolveVisualCellToLogical` on visual row 3:
      const mapRow1 = adapted.visualRowMap[3];
      expect(mapRow1.segments?.length).toBe(2);
      // Clicking `中` maps back to raw line 2 col 210
      expect(resolveVisualCellToLogical(mapRow1, row1Width - 6)).toEqual({
        logicalLine: 2,
        logicalCol: 210,
      });
      // Clicking `英` maps back to raw line 3 col 2
      expect(resolveVisualCellToLogical(mapRow1, row1Width - 4)).toEqual({
        logicalLine: 3,
        logicalCol: 2,
      });
      // Clicking `文` maps back to raw line 3 col 4
      expect(resolveVisualCellToLogical(mapRow1, row1Width - 2)).toEqual({
        logicalLine: 3,
        logicalCol: 4,
      });

      // Selection copy across visual rows 2..3 rejoins seamlessly with ZERO spurious newline or spaces!
      const buf = createMockTerminalBuffer(
        adapted.lines.map((text) => ({ text })),
        WRAP_COLS,
      );
      const copied = extractReflowAwareSelection(
        buf,
        { start: { x: 2, y: 2 }, end: { x: row1Width, y: 3 } },
        adapted.visualRowMap,
      );
      expect(copied).toBe(`这个APP首页${filler}${suffix}英文`);
    });

    it('never merges explicit Shift+Enter hard newlines in Chinese or English composer inputs', () => {
      const PANE_W = 213;
      const WRAP_COLS = 120;
      const DIV = '─'.repeat(PANE_W);

      // Case 1: short Chinese lines separated by Shift+Enter
      const shortCjk = [DIV, '> 第一行', '  第二行', DIV, '-- INSERT --'];
      const resShort = adaptAnsiLinesToCols(shortCjk, WRAP_COLS, 2, 6, { sourceWidth: PANE_W });
      expect(resShort.lines).toHaveLength(5);
      expect(stripAnsi(resShort.lines[1])).toBe('> 第一行');
      expect(stripAnsi(resShort.lines[2])).toBe('  第二行');
      expect(resShort.cursorVisualRow).toBe(2);
      expect(resShort.cursorVisualCol).toBe(6);

      // Case 2: medium 180-col Chinese line + long Chinese Shift+Enter second line (must NOT falsely word-wrap merge!)
      const mediumLine1 = `> ${'中'.repeat(89)}`; // 180 cols (< 211)
      const longLine2 = `  ${'文'.repeat(40)}`; // 82 cols continuous CJK, first breakable unit = 2 cols -> 180 + 2 <= 213!
      const resMediumCjk = adaptAnsiLinesToCols(
        [DIV, mediumLine1, longLine2, DIV, '-- INSERT --'],
        WRAP_COLS,
        2,
        10,
        { sourceWidth: PANE_W },
      );
      // mediumLine1 (180 cols -> 2 visual rows at 120) + longLine2 (82 cols -> 1 separate visual row, NOT merged!)
      expect(resMediumCjk.lines).toHaveLength(6); // topDiv + 2 + 1 + botDiv + footer
      expect(stripAnsi(resMediumCjk.lines[3])).toBe(longLine2);
      expect(resMediumCjk.visualRowMap[3].softWrapped).toBeUndefined();
      expect(resMediumCjk.cursorVisualRow).toBe(3);
      expect(resMediumCjk.cursorVisualCol).toBe(10);

      // Case 3: short English lines separated by Shift+Enter
      const shortEng = [DIV, '> first line', '  second line', DIV, '-- INSERT --'];
      const resEng = adaptAnsiLinesToCols(shortEng, WRAP_COLS, 2, 13, { sourceWidth: PANE_W });
      expect(resEng.lines).toHaveLength(5);
      expect(stripAnsi(resEng.lines[1])).toBe('> first line');
      expect(stripAnsi(resEng.lines[2])).toBe('  second line');
    });

    it('joins English word-wrapped composer lines with a single space and preserves unbroken URLs without extra spaces', () => {
      const PANE_W = 120;
      const WRAP_COLS = 80;
      const DIV = '─'.repeat(PANE_W);

      // 1) English word-wrap: line 1 stops at col 110 because `configuration_manager` (21 chars) didn't fit (110 + 1 + 21 = 132 > 120)
      const engLine1 = `> ${'word '.repeat(20)}update the`; // 2 + 100 + 10 = 112 cols
      const engLine2 = '  configuration_manager module cleanly';
      const engAdapted = adaptAnsiLinesToCols(
        [DIV, engLine1, engLine2, DIV, '-- INSERT --'],
        WRAP_COLS,
        2,
        2 + 'configuration_manager module cleanly'.length,
        { sourceWidth: PANE_W },
      );
      // 112 + 1 + 36 = 149 cols -> wraps cleanly into 2 continuous visual rows at 80 cols!
      expect(engAdapted.lines).toHaveLength(5); // topDiv + 2 composer rows + botDiv + footer
      const joinedEng = stripAnsi(engAdapted.lines[1]) + stripAnsi(engAdapted.lines[2]);
      expect(joinedEng).toContain('update the configuration_manager module cleanly');
      expect(joinedEng).not.toContain('theconfiguration_manager');
      expect(engAdapted.cursorVisualRow).toBe(2);
      expect(engAdapted.cursorVisualCol).toBe(displayWidth(engAdapted.lines[2]));

      // 2) Giant unbroken URL hard-wrapped at exact col 120 -> joins with ZERO extra space!
      const urlPart1 = `> https://example.com/${'a'.repeat(98)}`; // 2 + 20 + 98 = 120 cols exact
      const urlPart2 = '  bbbb/model_11500.pt';
      const urlAdapted = adaptAnsiLinesToCols(
        [DIV, urlPart1, urlPart2, DIV, '-- INSERT --'],
        WRAP_COLS,
        2,
        21,
        { sourceWidth: PANE_W },
      );
      expect(urlAdapted.lines).toHaveLength(5);
      const joinedUrl = stripAnsi(urlAdapted.lines[1]) + stripAnsi(urlAdapted.lines[2]);
      expect(joinedUrl).toBe(`> https://example.com/${'a'.repeat(98)}bbbb/model_11500.pt`);
    });

    it('handles 3-line soft-wrapped CJK paragraphs with right-margin slack and preserves a following Shift+Enter paragraph', () => {
      const PANE_W = 213;
      const WRAP_COLS = 171;
      const DIV = '─'.repeat(PANE_W);

      // 210-col row 0 (3 cols slack for cursor + wide char), 210-col row 1, short tail row 2, then explicit Shift+Enter row 3
      const r0 = `> ${'甲'.repeat(104)}`; // 2 + 208 = 210 cols
      const r1 = `  ${'乙'.repeat(104)}`; // 2 + 208 = 210 cols
      const r2 = '  丙丁'; // 2 + 4 = 6 cols (ends well before 213 -> hard break before r3!)
      const r3 = '  第二段独立输入';

      const adapted = adaptAnsiLinesToCols(
        [DIV, r0, r1, r2, r3, DIV, '-- INSERT --'],
        WRAP_COLS,
        3,
        6, // cursor right after `  丙丁`
        { sourceWidth: PANE_W },
      );

      // Paragraph 1 total width: 2 + 208 + 208 + 4 = 422 cols -> wraps into 3 continuous visual rows at 171 cols (170 + 170 + 82)
      // Paragraph 2 (`  第二段独立输入`) stays on its own separate 4th visual row!
      // Total lines: topDiv + 3 (para 1) + 1 (para 2) + botDiv + footer = 7
      expect(adapted.lines).toHaveLength(7);
      const p1Joined =
        stripAnsi(adapted.lines[1]) + stripAnsi(adapted.lines[2]) + stripAnsi(adapted.lines[3]);
      expect(p1Joined).toBe(`> ${'甲'.repeat(104)}${'乙'.repeat(104)}丙丁`);
      expect(stripAnsi(adapted.lines[4])).toBe('  第二段独立输入');
      expect(adapted.visualRowMap[4].softWrapped).toBeUndefined();

      // Cursor at (3, 6) lands at end of visual row 3 (col 82)
      expect(adapted.cursorVisualRow).toBe(3);
      expect(adapted.cursorVisualCol).toBe(displayWidth(adapted.lines[3]));
      // Clicking `丙` on visual row 3 resolves to logicalLine 3, logicalCol 2
      expect(resolveVisualCellToLogical(adapted.visualRowMap[3], displayWidth(adapted.lines[3]) - 4)).toEqual({
        logicalLine: 3,
        logicalCol: 2,
      });
    });
  });

  describe('body prose & bullet soft-wrap unwrapping and wide status-footer compaction', () => {
    function displayWidth(s: string): number {
      let w = 0;
      for (const ch of stripAnsi(s)) {
        w += getCharDisplayWidth(ch.codePointAt(0)!);
      }
      return w;
    }

    it('unwraps exact %291 body prose lines 30-31 (213 -> 174) into 2 continuous visual rows with exact segments and copy-paste', () => {
      const PANE_W = 213;
      const WRAP_COLS = 174;
      const line30 =
        '  已设好 ~22:54 自动巡检：届时号 1 M1-K2 刚好完训，我会自动拉回 .pt 与完整门禁报告（切换频率、防抖指标、专家分布），同时回报号 2 M0-K3 的 Stage A/B 进度与显存峰值，届时我们决定号 1 是提档 2560 envs';
      const line31 = '  续训还是先停机省 CU！';

      expect(displayWidth(line30)).toBe(197);
      expect(displayWidth(line31)).toBe(23);

      const adapted = adaptAnsiLinesToCols([line30, line31], WRAP_COLS, 0, 0, {
        sourceWidth: PANE_W,
      });

      // Flows continuously into 2 visual rows (NOT 3!)
      expect(adapted.lines).toHaveLength(2);
      const row0 = stripAnsi(adapted.lines[0]);
      const row1 = stripAnsi(adapted.lines[1]);
      expect(displayWidth(row0)).toBeLessThanOrEqual(WRAP_COLS);
      expect(displayWidth(row1)).toBeLessThanOrEqual(WRAP_COLS);
      expect(row1).toContain('2560 envs 续训还是先停机省 CU！');
      expect(adapted.visualRowMap[0].softWrapped).toBeUndefined();
      expect(adapted.visualRowMap[1].softWrapped).toBe(true);

      // Fine-grained segments on visual row 1 map back to both raw line 0 and raw line 1
      const mapRow1 = adapted.visualRowMap[1];
      expect(mapRow1.segments?.length).toBe(2);
      const row1W = displayWidth(row1);
      // Clicking `续` maps to raw line 1 col 2 (right after its 2-space indent)
      const xuOffsetFromEnd = displayWidth('续训还是先停机省 CU！');
      expect(resolveVisualCellToLogical(mapRow1, row1W - xuOffsetFromEnd)).toEqual({
        logicalLine: 1,
        logicalCol: 2,
      });
      // Clicking `s` in `envs` maps to raw line 0 col 196
      expect(resolveVisualCellToLogical(mapRow1, row1W - xuOffsetFromEnd - 2)).toEqual({
        logicalLine: 0,
        logicalCol: 196,
      });

      // Selection copy across visual rows 0..1 produces zero spurious newlines
      const buf = createMockTerminalBuffer(
        adapted.lines.map((text) => ({ text })),
        WRAP_COLS,
      );
      const copied = extractReflowAwareSelection(
        buf,
        { start: { x: 2, y: 0 }, end: { x: row1W, y: 1 } },
        adapted.visualRowMap,
      );
      expect(copied).toBe(`${line30.slice(2)} ${line31.slice(2)}`);
    });

    it('unwraps 3-line hanging-indent bullets continuously without merging separate bullets or numbered items', () => {
      const PANE_W = 213;
      const WRAP_COLS = 174;
      // Line 0: 212 cols ending with CJK `一` (hard-wrap right at margin)
      const b0 = `  • 明天上午直接先跑通${'测'.repeat(94)}一`;
      expect(displayWidth(b0)).toBe(212);
      // Line 1: 199 cols starting with hanging indent `    次性...` ending with `随后直接在 S600`
      const b1 = `    次性完整验证，${'验'.repeat(83)}随后直接在 S600`;
      expect(displayWidth(b1)).toBe(199);
      // Line 2: word-wrapped continuation `    真机调试窗完成` (first token 14 cols -> 199 + 1 + 14 = 214 > 211)
      const b2 = '    真机调试窗完成';

      // Flat-indent bullet (`  • ...` + `  ...`) and hanging-indent numbered list (`  1. ...` + `     ...`)
      const flat0 = `  • 平齐缩进条目${'平'.repeat(96)}一`;
      expect(displayWidth(flat0)).toBe(210);
      const flat1 = '  次性平齐续行';

      // Two separate bullets (even when bullet 1 reaches col 212!) MUST NEVER merge
      const sep1 = `  • 第一条独立要点${'甲'.repeat(97)}`;
      expect(displayWidth(sep1)).toBe(212);
      const sep2 = '  • 第二条独立要点不应被合并';

      // Two separate numbered & Chinese-numbered items MUST NEVER merge (while numbered continuation DOES merge)
      const num1 = `  1. 第一步验证${'乙'.repeat(98)}一`;
      const num1Cont = '     次性编号续行';
      const num2 = '  2. 第二步验证独立成行';
      const cn1 = `  一、总览说明${'丙'.repeat(99)}`;
      const cn2 = '  二、详细方案独立成行';

      const adapted = adaptAnsiLinesToCols(
        [b0, b1, b2, flat0, flat1, sep1, sep2, num1, num1Cont, num2, cn1, cn2],
        WRAP_COLS,
        0,
        0,
        { sourceWidth: PANE_W },
      );

      // First 3 raw bullet lines (total ~422 cols) re-wrap into 3 continuous visual rows
      const bulletJoined =
        stripAnsi(adapted.lines[0]) + stripAnsi(adapted.lines[1]) + stripAnsi(adapted.lines[2]);
      expect(bulletJoined).toContain('一次性完整验证');
      expect(bulletJoined).not.toContain('一 次性');
      expect(bulletJoined).toContain('随后直接在 S600 真机调试窗完成');
      expect(adapted.visualRowMap[1].softWrapped).toBe(true);
      expect(adapted.visualRowMap[2].softWrapped).toBe(true);

      // Flat-indent bullet & numbered continuation both unwrapped cleanly without extra spaces
      const allPlainJoined = adapted.lines.map(stripAnsi).join('\n');
      expect(allPlainJoined).toContain('一次性平齐续行');
      expect(allPlainJoined).toContain('一次性编号续行');

      // `sep2`, `num2`, and `cn2` each begin on their own fresh (non-softWrapped) visual row
      const idxSep2 = adapted.lines.findIndex((l) => stripAnsi(l).includes('• 第二条独立要点'));
      const idxNum2 = adapted.lines.findIndex((l) => stripAnsi(l).includes('2. 第二步验证'));
      const idxCn2 = adapted.lines.findIndex((l) => stripAnsi(l).includes('二、详细方案'));
      expect(idxSep2).toBeGreaterThan(2);
      expect(stripAnsi(adapted.lines[idxSep2]).startsWith('  • 第二条独立要点')).toBe(true);
      expect(adapted.visualRowMap[idxSep2].softWrapped).toBeUndefined();
      expect(stripAnsi(adapted.lines[idxNum2]).startsWith('  2. 第二步验证')).toBe(true);
      expect(adapted.visualRowMap[idxNum2].softWrapped).toBeUndefined();
      expect(stripAnsi(adapted.lines[idxCn2]).startsWith('  二、详细方案')).toBe(true);
      expect(adapted.visualRowMap[idxCn2].softWrapped).toBeUndefined();
    });

    it('never merges short explicit newlines, TUI status rows, Markdown pipe tables, box tables, diffs, or fenced code blocks', () => {
      const PANE_W = 213;
      const WRAP_COLS = 120;
      const longSuffix = 'a'.repeat(185);
      const lines = [
        '  Run /swarm board (default shortcut alt+s) to open the live board.',
        '',
        '  单独短段落第一行。',
        '  单独短段落第二行。',
        `  ● Swarm(Colab GPU smoke test and MoE plan)  ${longSuffix.slice(0, 165)}`,
        '  ● Agent(worker: Swarm Worker (moe-architect))  VRAM threshold mapping',
        `  Thought for 14s ${'x'.repeat(195)}`,
        '  普通正文不应并入 Thought 行',
        `  | Track | Description ${' '.repeat(170)} | Status |`,
        `  | ----- | ----------- ${'-'.repeat(170)} | ------ |`,
        '  ```ts',
        `  const veryLongCodeLine = "${'k'.repeat(182)}";`,
        '  const nextCodeLine = 42;',
        '  ```',
        `+const addedDiffLine = "${'d'.repeat(186)}";`,
        `-const removedDiffLine = "${'r'.repeat(184)}";`,
        `  ${'中'.repeat(70)}。`,
        `  ${'文'.repeat(45)}`,
      ];

      const adapted = adaptAnsiLinesToCols(lines, WRAP_COLS, 0, 0, { sourceWidth: PANE_W });
      // Every single line above must stay logically separated (ZERO multi-line segments!)
      expect(adapted.visualRowMap.every((m) => !m.segments)).toBe(true);
      expect(adapted.lines.some((l) => stripAnsi(l) === '  单独短段落第一行。')).toBe(true);
      expect(adapted.lines.some((l) => stripAnsi(l) === '  单独短段落第二行。')).toBe(true);
      expect(adapted.lines.some((l) => stripAnsi(l).includes('const nextCodeLine = 42;'))).toBe(true);
      expect(adapted.lines.some((l) => stripAnsi(l).startsWith('  普通正文不应并入 Thought 行'))).toBe(true);
      expect(adapted.lines.some((l) => stripAnsi(l).startsWith('  ● Agent(worker:'))).toBe(true);
    });

    it('compresses wide right-aligned status footers (213 -> 174 and tight widths) onto 1 single visual row', () => {
      // 1) Exact %291 footer: `? for shortcuts` + 163 spaces + `Gemini Neon · xhigh · 2 subagent(s)` = 213 cols
      const footer213 =
        '\x1b[90m? for shortcuts\x1b[39m' +
        ' '.repeat(163) +
        '\x1b[2mGemini Neon · xhigh · 2 subagent(s)\x1b[0m';
      expect(displayWidth(footer213)).toBe(213);

      const at174 = adaptAnsiLineToCols(footer213, 174);
      expect(at174.lines).toHaveLength(1);
      expect(at174.rowOffsets).toEqual([0]);
      const plain174 = stripAnsi(at174.lines[0]);
      expect(displayWidth(plain174)).toBe(174);
      expect(plain174.startsWith('? for shortcuts')).toBe(true);
      expect(plain174.endsWith('Gemini Neon · xhigh · 2 subagent(s)')).toBe(true);

      // 2) 120-space footer compressed to 100 cols
      const footer120 = `? for shortcuts${' '.repeat(120)}Gemini Neon · xhigh · 2 subagent(s)`;
      const at100 = adaptAnsiLineToCols(footer120, 100);
      expect(at100.lines).toHaveLength(1);
      expect(displayWidth(at100.lines[0])).toBe(100);

      // 3) Leading-indented + wide-gap footer fits tightly on 1 row when interior + leading spaces suffice
      const indentedFooter = `  ? for shortcuts${' '.repeat(140)}Gemini Neon · xhigh · 2 subagent(s)`;
      const at52 = adaptAnsiLineToCols(indentedFooter, 52);
      expect(at52.lines).toHaveLength(1);
      expect(stripAnsi(at52.lines[0])).toBe('? for shortcuts  Gemini Neon · xhigh · 2 subagent(s)');

      // 4) Unbordered `│`-separated status footer also compacts onto 1 single row
      const barFooter =
        '\x1b[36m-- INSERT --\x1b[0m │ ? for shortcuts' +
        ' '.repeat(120) +
        'Gemini Neon · xhigh';
      const barAt100 = adaptAnsiLineToCols(barFooter, 100);
      expect(barAt100.lines).toHaveLength(1);
      expect(displayWidth(barAt100.lines[0])).toBe(100);
    });

    it('unwraps exact soft-wrapped in-body agy user prompt (213 -> 174) into 2 continuous visual rows with ANSI, segments, and unbroken copy', () => {
      const PANE_W = 213;
      const WRAP_COLS = 174;
      const plainPrompt0 =
        '> 现在我们绝不能乐观gen2没有复现出来我觉得别人的很容易就把我们打败了可能，所以最终可能使用gen2才能是冠军模型，目前的你最新的gen2是否有视频生成，上传到我的drive上吧，你直接用holomotion:1.2的账户1的网盘，里面之前已';
      const plainPrompt1 = '  经放过一些视频了，就是按照日期文件夹放的';
      const rawPrompt0 = `\x1b[1m\x1b[34m${plainPrompt0}\x1b[0m`;
      const rawPrompt1 = `\x1b[1m\x1b[34m${plainPrompt1}\x1b[0m`;

      expect(displayWidth(rawPrompt0)).toBe(212);
      expect(displayWidth(rawPrompt1)).toBe(42);

      const adapted = adaptAnsiLinesToCols([rawPrompt0, rawPrompt1], WRAP_COLS, 0, 0, {
        sourceWidth: PANE_W,
      });

      // Strictly 2 continuous visual rows (NOT 3 with a premature hard break between `已` and `经`!)
      expect(adapted.lines).toHaveLength(2);
      const row0 = stripAnsi(adapted.lines[0]);
      const row1 = stripAnsi(adapted.lines[1]);
      expect(displayWidth(row0)).toBeLessThanOrEqual(WRAP_COLS);
      expect(displayWidth(row1)).toBeLessThanOrEqual(WRAP_COLS);
      expect(row0 + row1).toBe(`${plainPrompt0}${plainPrompt1.slice(2)}`);
      expect(row1).toContain('里面之前已经放过一些视频了，就是按照日期文件夹放的');
      expect(row1).not.toContain('已 经');
      // Exact bold blue ANSI preserved across both re-wrapped visual rows
      expect(adapted.lines[0]).toContain('\x1b[1m\x1b[34m');
      expect(adapted.lines[1]).toContain('\x1b[1;34m');
      expect(adapted.visualRowMap[0].softWrapped).toBeUndefined();
      expect(adapted.visualRowMap[1].softWrapped).toBe(true);

      // Fine-grained click segments map `已` -> raw line 0 col 210 and `经` -> raw line 1 col 2
      const mapRow1 = adapted.visualRowMap[1];
      expect(mapRow1.segments?.length).toBe(2);
      const row1W = displayWidth(row1);
      const jingOffsetFromEnd = displayWidth('经放过一些视频了，就是按照日期文件夹放的');
      const jingVisualCol = row1W - jingOffsetFromEnd;
      expect(resolveVisualCellToLogical(mapRow1, jingVisualCol - 2)).toEqual({
        logicalLine: 0,
        logicalCol: 210,
      });
      expect(resolveVisualCellToLogical(mapRow1, jingVisualCol)).toEqual({
        logicalLine: 1,
        logicalCol: 2,
      });

      // Reflow-aware copy across visual rows 0..1 produces a single unbroken string with zero spurious newline
      const buf = createMockTerminalBuffer(
        adapted.lines.map((text) => ({ text })),
        WRAP_COLS,
      );
      const copied = extractReflowAwareSelection(
        buf,
        { start: { x: 0, y: 0 }, end: { x: row1W, y: 1 } },
        adapted.visualRowMap,
      );
      expect(copied).toBe(`${plainPrompt0}${plainPrompt1.slice(2)}`);

      // Also verify `\x1b[39m\x1b[22m` partial SGR resets, 1-cell bg-padded CJK wrap, `❯ `/`› `/indented/flat/ASCII word-wrap prompts
      const bgPadded0 = `\x1b[1m\x1b[36m${plainPrompt0} \x1b[39m\x1b[22m`;
      const bgPadded1 = `\x1b[1m\x1b[36m${plainPrompt1}\x1b[39m\x1b[22m`;
      const bgAdapted = adaptAnsiLinesToCols([bgPadded0, bgPadded1], WRAP_COLS, 0, 0, {
        sourceWidth: PANE_W,
      });
      expect(bgAdapted.lines).toHaveLength(2);
      expect(stripAnsi(bgAdapted.lines[1])).toContain('里面之前已经放过一些视频了，就是按照日期文件夹放的');

      const claude0 = `❯ 请帮我排查这个长提示词换行问题${'测'.repeat(90)}已`;
      const claude1 = '  经复现并确认修复';
      const codex0 = `› ${'word '.repeat(38)}update the`; // 2 + 190 + 10 = 202 cols
      const codex1 = '  configuration_manager module cleanly';
      const indented0 = `  > 缩进提示词内容${'甲'.repeat(96)}一`;
      const indented1 = '    次性合并无空格';
      const flat0 = `> 平齐换行提示词${'乙'.repeat(97)}一`;
      const flat1 = '次性平齐合并';

      const variants = adaptAnsiLinesToCols(
        [claude0, claude1, '', codex0, codex1, '', indented0, indented1, '', flat0, flat1],
        WRAP_COLS,
        0,
        0,
        { sourceWidth: PANE_W },
      );
      const joinedVariants = variants.lines.map(stripAnsi).join('\n');
      expect(joinedVariants).toContain('已经复现并确认修复');
      expect(joinedVariants).toContain('update the configuration_manager module cleanly');
      expect(joinedVariants).toContain('一次性合并无空格');
      expect(joinedVariants).toContain('一次性平齐合并');
    });

    it('never merges explicit Shift+Enter prompts, attachment/status rows, consecutive prompts, prose-to-prompt, or shell prompts', () => {
      const PANE_W = 213;
      const WRAP_COLS = 120;
      const longPrompt = `\x1b[1m\x1b[34m> ${'甲'.repeat(105)}\x1b[0m`; // 212 cols
      const longProse = `  ${'乙'.repeat(105)}`; // 212 cols
      const mediumPrompt = `> ${'中'.repeat(89)}`; // 180 cols (< right margin)
      const lines = [
        // 1) Short explicit Shift+Enter prompt
        '> 第一行',
        '  第二行',
        '',
        // 2) Medium explicit Shift+Enter prompt
        mediumPrompt,
        `  ${'文'.repeat(40)}`,
        '',
        // 3) Full-width prompt followed by attachment pill, Thought, Used, divider
        longPrompt,
        '  ▸ 📎 1 image(s)',
        '  ▾ 📎 2 files attached',
        longPrompt,
        '○ Thought for 8s',
        longPrompt,
        '● Used 3 tools',
        longPrompt,
        '─'.repeat(PANE_W),
        '',
        // 4) Two consecutive full-width `> ` prompts / blockquotes
        longPrompt,
        '> 第二条独立提示词不应并入第一条',
        '',
        // 5) Full-width prose followed by `> ` / `❯ ` / `› ` prompts
        longProse,
        '> 下一轮用户提示词不应并入正文',
        longProse,
        '❯ Claude 下一轮提示词',
        longProse,
        '› Codex 下一轮提示词',
        '',
        // 6) Shell prompts (`$ `, `➜ `, `λ `) remain excluded
        `$ echo ${'a'.repeat(205)}`,
        '  continuation_not_merged',
        `➜ git commit -m ${'b'.repeat(196)}`,
        '  continuation_not_merged_2',
      ];

      const adapted = adaptAnsiLinesToCols(lines, WRAP_COLS, 0, 0, { sourceWidth: PANE_W });
      // ZERO lines above should have been merged into multi-line segments!
      expect(adapted.visualRowMap.every((m) => !m.segments)).toBe(true);
      const plains = adapted.lines.map(stripAnsi);
      expect(plains).toContain('> 第一行');
      expect(plains).toContain('  第二行');
      expect(plains).toContain('  ▸ 📎 1 image(s)');
      expect(plains).toContain('  ▾ 📎 2 files attached');
      expect(plains).toContain('○ Thought for 8s');
      expect(plains).toContain('● Used 3 tools');
      expect(plains.some((l) => l === '> 第二条独立提示词不应并入第一条')).toBe(true);
      expect(plains.some((l) => l === '> 下一轮用户提示词不应并入正文')).toBe(true);
      expect(plains.some((l) => l === '❯ Claude 下一轮提示词')).toBe(true);
      expect(plains.some((l) => l === '› Codex 下一轮提示词')).toBe(true);
      expect(plains).toContain('  continuation_not_merged');
      expect(plains).toContain('  continuation_not_merged_2');
    });
  });

  describe('cross-line ANSI SGR carry-over propagation & structured SGR tracking', () => {
    const measureCols = (s: string) => {
      let w = 0;
      for (const ch of stripAnsi(s)) {
        w += getCharDisplayWidth(ch.codePointAt(0)!);
      }
      return w;
    };
    const QUESTION_OPT1_ROW0 =
      '> 1. (Recommended) 按地形路段动态分段配置策略，支持4档模式：normal(常规直道允许正常绕障与提速) / cautious(窄道与湿滑坡段降速并收紧横向绕障幅度) / strict(冰面窄弯禁绕) /';
    const QUESTION_OPT1_ROW1 = 'stair(楼梯段自动限速<=0.6m/s且禁止横向大绕防掉出楼梯）';
    const QUESTION_OPT2 = '  2. 只做路径级统一参数，不区分路段级避障模式';

    it('propagates tmux 3.4 cross-line SGR carry-over for Question 2/4, bold+blue->yellow, compound 0;2;3, 94m inline wrap, 90m divider/footer, empty lines, OSC 8, 256/RGB (; and :), and is strictly idempotent', () => {
      // 1) Question 2/4 selected option (\x1b[94m carry-over across wrapped row -> \x1b[39m cancel on option 2)
      const q24Raw = [
        `\x1b[94m${QUESTION_OPT1_ROW0}`,
        QUESTION_OPT1_ROW1,
        `\x1b[39m${QUESTION_OPT2}`,
      ];
      const q24Prop = propagateCrossLineSgr(q24Raw);
      expect(q24Prop).toEqual([
        `\x1b[94m${QUESTION_OPT1_ROW0}\x1b[0m`,
        `\x1b[94m${QUESTION_OPT1_ROW1}\x1b[0m`,
        QUESTION_OPT2,
      ]);
      // Strict idempotency
      expect(propagateCrossLineSgr(q24Prop)).toEqual(q24Prop);

      // 2) Bold+blue -> yellow carry-over (%105 L43->L44): preserves bold (1) while replacing fg 34->33 => \x1b[1;33m
      const boldBlueToYellow = [
        '\x1b[1m\x1b[34mstair(楼梯段自动限速<=0.6m/s)',
        '\x1b[33m?\x1b[0m 确认执行',
        'plain after reset',
      ];
      const bbyProp = propagateCrossLineSgr(boldBlueToYellow);
      expect(bbyProp).toEqual([
        '\x1b[1m\x1b[34mstair(楼梯段自动限速<=0.6m/s)\x1b[0m',
        '\x1b[1;33m?\x1b[0m 确认执行',
        'plain after reset',
      ]);
      expect(propagateCrossLineSgr(bbyProp)).toEqual(bbyProp);

      // 3) Compound \x1b[0;2;3m dim+italic carry-over (%5 L42->L43): 0 clears bold before applying dim+italic
      const recapRaw = [
        '\x1b[2;3m  ↳ \x1b[1mRecap: \x1b[0;2;3m原入口仍可能命中旧页',
        '           面缓存。',
        '\x1b[0m',
        'normal next line',
      ];
      const recapProp = propagateCrossLineSgr(recapRaw);
      expect(recapProp).toEqual([
        '\x1b[2;3m  ↳ \x1b[1mRecap: \x1b[0;2;3m原入口仍可能命中旧页\x1b[0m',
        '\x1b[2;3m           面缓存。\x1b[0m',
        '',
        'normal next line',
      ]);
      expect(propagateCrossLineSgr(recapProp)).toEqual(recapProp);

      // 4) Inline \x1b[94m wrap (%63 L12->L13): WPS_Overf / lows=0\x1b[39m。
      const inlineWrapRaw = [
        '  • \x1b[1m全套校验\x1b[0m：\x1b[94mSlides=22, WPS_Overf',
        'lows=0\x1b[39m。',
      ];
      const inlineWrapProp = propagateCrossLineSgr(inlineWrapRaw);
      expect(inlineWrapProp).toEqual([
        '  • \x1b[1m全套校验\x1b[0m：\x1b[94mSlides=22, WPS_Overf\x1b[0m',
        '\x1b[94mlows=0\x1b[39m。',
      ]);
      expect(propagateCrossLineSgr(inlineWrapProp)).toEqual(inlineWrapProp);

      // 5) \x1b[90m divider/footer carry-over (%13 / %105)
      const dividerFooterRaw = [
        '... \x1b[90m · 3m27s',
        '────────────────────',
        '? for shortcuts\x1b[39m  Gemini Neon',
      ];
      const dividerFooterProp = propagateCrossLineSgr(dividerFooterRaw);
      expect(dividerFooterProp).toEqual([
        '... \x1b[90m · 3m27s\x1b[0m',
        '\x1b[90m────────────────────\x1b[0m',
        '\x1b[90m? for shortcuts\x1b[39m  Gemini Neon',
      ]);
      expect(propagateCrossLineSgr(dividerFooterProp)).toEqual(dividerFooterProp);

      // 6) Empty-line carry-over & SGR-only blank reset lines
      const emptyCarryRaw = [
        '\x1b[94mparagraph line 1',
        '',
        'paragraph line 3',
        '\x1b[39m',
        'after blank fg reset',
      ];
      const emptyCarryProp = propagateCrossLineSgr(emptyCarryRaw);
      expect(emptyCarryProp).toEqual([
        '\x1b[94mparagraph line 1\x1b[0m',
        '',
        '\x1b[94mparagraph line 3\x1b[0m',
        '',
        'after blank fg reset',
      ]);
      expect(propagateCrossLineSgr(emptyCarryProp)).toEqual(emptyCarryProp);

      // 7) OSC 8 hyperlink preservation (both BEL and ST terminators) across carried SGR
      const osc8Raw = [
        '\x1b[94mCheck link:',
        '\x1b]8;;https://example.com/docs\x07Open Docs\x1b]8;;\x07',
        '\x1b]8;;https://example.com/spec\x1b\\Spec\x1b]8;;\x1b\\\x1b[39m',
        'plain',
      ];
      const osc8Prop = propagateCrossLineSgr(osc8Raw);
      expect(osc8Prop).toEqual([
        '\x1b[94mCheck link:\x1b[0m',
        '\x1b[94m\x1b]8;;https://example.com/docs\x07Open Docs\x1b]8;;\x07\x1b[0m',
        '\x1b[94m\x1b]8;;https://example.com/spec\x1b\\Spec\x1b]8;;\x1b\\\x1b[39m',
        'plain',
      ]);
      expect(propagateCrossLineSgr(osc8Prop)).toEqual(osc8Prop);

      // 8) 256-color, RGB (; and ISO-8613-3 : forms), styled underline 4:3 / 21 / 24, underline color 58 / 59, and partial attr resets 22..29
      const richSgrRaw = [
        '\x1b[1;3;4:3;38;5;208;48;2;10;20;30;58:5:196mstyled start',
        '\x1b[22;23;49mstill curly orange underline',
        '\x1b[4:0;59;38:2::12:34:56mrgb colon only',
        '\x1b[21;5;7;8;9;48:5:236mall attrs',
        '\x1b[24;25;27;28;29;39;49mback to default',
        'plain tail',
      ];
      const richSgrProp = propagateCrossLineSgr(richSgrRaw);
      expect(richSgrProp).toEqual([
        '\x1b[1;3;4:3;38;5;208;48;2;10;20;30;58:5:196mstyled start\x1b[0m',
        '\x1b[4:3;38;5;208;58:5:196mstill curly orange underline\x1b[0m',
        '\x1b[38:2::12:34:56mrgb colon only\x1b[0m',
        '\x1b[21;5;7;8;9;38:2::12:34:56;48:5:236mall attrs\x1b[0m',
        'back to default',
        'plain tail',
      ]);
      expect(propagateCrossLineSgr(richSgrProp)).toEqual(richSgrProp);
    });

    it('keeps Question 2/4 selected option continuously blue with zero mid-option \\x1b[0m across Desktop 177-col and Mobile 48-col reflow', () => {
      const PANE_W = 213;
      expect(measureCols(QUESTION_OPT1_ROW0)).toBe(168);
      expect(measureCols(QUESTION_OPT1_ROW1)).toBe(54);

      const rawLines = [
        '  Question 2/4 · 地形分段策略',
        `\x1b[94m${QUESTION_OPT1_ROW0}`,
        QUESTION_OPT1_ROW1,
        `\x1b[39m${QUESTION_OPT2}`,
      ];

      // Desktop 177-col wrap (exact screenshot column width: splits right at `stair(楼` | `梯段...`)
      const desktop = adaptAnsiLinesToCols(rawLines, 177, 1, 0, { sourceWidth: PANE_W });
      const desktopPlains = desktop.lines.map(stripAnsi);
      const opt1Line0Idx = desktopPlains.findIndex((l) => l.startsWith('> 1. (Recommended)'));
      expect(opt1Line0Idx).toBe(1);
      expect(desktopPlains[opt1Line0Idx]).toMatch(/strict\(冰面窄弯禁绕\) \/ stair\(楼$/);
      expect(desktopPlains[opt1Line0Idx + 1]).toBe('梯段自动限速<=0.6m/s且禁止横向大绕防掉出楼梯）');
      expect(desktopPlains[opt1Line0Idx + 2]).toBe(QUESTION_OPT2);

      // Zero `\x1b[0m` mid-option before `stair(楼`!
      const rawOpt1Row0 = desktop.lines[opt1Line0Idx];
      const rawOpt1Row1 = desktop.lines[opt1Line0Idx + 1];
      const rawOpt2Row = desktop.lines[opt1Line0Idx + 2];
      const stairIdx = rawOpt1Row0.indexOf('stair(楼');
      expect(stairIdx).toBeGreaterThan(0);
      expect(rawOpt1Row0.startsWith('\x1b[94m')).toBe(true);
      expect(rawOpt1Row0.slice(0, stairIdx)).not.toContain('\x1b[0m');
      expect(rawOpt1Row0.slice(0, stairIdx)).not.toContain('\x1b[39m');
      // Continuation visual row 2 stays continuously blue
      expect(rawOpt1Row1.startsWith('\x1b[94m')).toBe(true);
      expect(rawOpt1Row1.slice(0, rawOpt1Row1.indexOf('梯段'))).not.toContain('\x1b[0m');
      // Option 2 is cleanly white (default SGR, no stale \x1b[94m or \x1b[39m)
      expect(rawOpt2Row).toBe(QUESTION_OPT2);

      // Mobile 48-col wrap: every visual line of option 1 starts with \x1b[94m and never resets mid-option; option 2 stays white
      const mobile = adaptAnsiLinesToCols(rawLines, 48, 1, 0, { sourceWidth: PANE_W });
      const mobilePlains = mobile.lines.map(stripAnsi);
      const mobOpt1Start = mobilePlains.findIndex((l) => l.startsWith('> 1. (Recommended)'));
      const mobOpt2Start = mobilePlains.findIndex((l) => l.startsWith('  2. 只做路径级统一参数'));
      expect(mobOpt1Start).toBeGreaterThanOrEqual(1);
      expect(mobOpt2Start).toBeGreaterThan(mobOpt1Start + 2);
      for (let r = mobOpt1Start; r < mobOpt2Start; r++) {
        const line = mobile.lines[r];
        expect(line.startsWith('\x1b[94m')).toBe(true);
        const bodyBeforeTrailReset = line.endsWith('\x1b[0m') ? line.slice(0, -4) : line;
        expect(bodyBeforeTrailReset).not.toContain('\x1b[0m');
        expect(bodyBeforeTrailReset).not.toContain('\x1b[39m');
      }
      for (let r = mobOpt2Start; r < mobile.lines.length; r++) {
        expect(mobile.lines[r]).not.toContain('\x1b[94m');
      }

      // Compound \x1b[0;2;3m and partial \x1b[39m resets inside intra-line wrapping never leak stale SGR strings
      const wrappedCompound = adaptAnsiLinesToCols(
        [`\x1b[1mHeader \x1b[0;2;3m${'a'.repeat(50)}\x1b[22m\x1b[23m${'b'.repeat(50)}`],
        40,
        0,
        0,
      );
      expect(wrappedCompound.lines.length).toBeGreaterThanOrEqual(3);
      // Row 1 (inside \x1b[0;2;3m) carries clean dim+italic `\x1b[2;3m`, NOT bold `\x1b[1m` or `\x1b[0;2;3m`
      expect(wrappedCompound.lines[1].startsWith('\x1b[2;3m')).toBe(true);
      // Final row (after \x1b[22m\x1b[23m) has clean default SGR (no stale escape prefix!)
      expect(wrappedCompound.lines[wrappedCompound.lines.length - 1].startsWith('\x1b[')).toBe(false);
    });
  });
});
