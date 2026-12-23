import { describe, expect, it } from 'vitest';
import { trimMobileTuiFooterLines } from '@agent-monitor/shared';

function makeLines(count: number, prefix = 'line'): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i}`);
}

describe('trimMobileTuiFooterLines', () => {
  it('trims both ? for shortcuts and the detached task-block divider in train:2.1 shape', () => {
    const lines = [
      ...makeLines(48, 'chat'),
      '────────────────────────────────────────────────────────────', // 48: prompt top border
      '> 请继续分析日志', // 49: cursorY
      '────────────────────────────────────────────────────────────', // 50: prompt bottom border
      '  ● 2 background tasks running', // 51
      '  ↳ train_eval.py (running 12m)', // 52
      '  ↳ tensorboard (running 12m)', // 53
      '\x1b[90m────────────────────────────────────────────────────────────\x1b[0m', // 54: detached footer divider
      '\x1b[2m  ? for shortcuts                                          \x1b[0m', // 55: shortcut hint footer
    ];

    const trimmed = trimMobileTuiFooterLines(lines, 49);
    expect(trimmed).toHaveLength(54);
    expect(trimmed[49]).toBe('> 请继续分析日志');
    expect(trimmed[53]).toBe('  ↳ tensorboard (running 12m)');
    expect(trimmed.join('\n')).not.toContain('? for shortcuts');
  });

  it('preserves Vim mode status footers (-- INSERT -- / -- NORMAL -- / -- VISUAL -- / -- REPLACE --) even when ? for shortcuts is on the same row', () => {
    const vimFooters = [
      '\x1b[1m-- INSERT --\x1b[0m \x1b[90m? for shortcuts\x1b[39m                    \x1b[2mGemini Neon · xhigh',
      '\x1b[1m-- NORMAL --\x1b[0m \x1b[90m? for shortcuts\x1b[39m                    \x1b[2mGemini Neon · xhigh',
      '\x1b[1m-- VISUAL --\x1b[0m \x1b[90m? for shortcuts\x1b[39m',
      '\x1b[1m-- REPLACE --\x1b[0m \x1b[90m? for shortcuts\x1b[39m',
    ];
    for (const footer of vimFooters) {
      const lines = [
        ...makeLines(51, 'chat'),
        '────────────────────────────────────────────────────────────', // 51
        '> ', // 52: cursorY
        '────────────────────────────────────────────────────────────', // 53
        '  ● Swarm(Agent Monitor)  Done · 12 posts', // 54
        '────────────────────────────────────────────────────────────', // 55
        footer, // 56: Vim mode status bar
      ];
      const trimmed = trimMobileTuiFooterLines(lines, 52);
      expect(trimmed).toEqual(lines);
    }
  });

  it('trims pure ? for shortcuts while preserving the > prompt box bottom border in non-vim agy shape', () => {
    const lines = [
      ...makeLines(52, 'chat'),
      '────────────────────────────────────────────────────────────', // 52: prompt top border
      '> ', // 53: cursorY
      '────────────────────────────────────────────────────────────', // 54: prompt bottom border (cursorY === divIdx - 1)
      '\x1b[90m  ? for shortcuts\x1b[0m', // 55: plain shortcut footer without vim mode
    ];

    const trimmed = trimMobileTuiFooterLines(lines, 53);
    expect(trimmed).toHaveLength(55);
    expect(trimmed[53]).toBe('> ');
    expect(trimmed[54]).toBe('────────────────────────────────────────────────────────────');
  });

  it('strips trailing blank rows below ? for shortcuts and above a detached footer divider', () => {
    const lines = [
      ...makeLines(20, 'chat'),
      '────────────────────────', // 20
      '> prompt', // 21: cursorY
      '────────────────────────', // 22
      '  ● background task', // 23
      '   ', // 24: blank row above divider
      '\x1b[90m════════════════════════\x1b[0m', // 25: detached divider
      '\x1b[0m', // 26: ANSI-only blank row
      '  ? for shortcuts', // 27: footer
      '', // 28: trailing blank
      '   \x1b[0m  ', // 29: trailing ANSI blank
    ];

    const trimmed = trimMobileTuiFooterLines(lines, 21);
    expect(trimmed).toHaveLength(24);
    expect(trimmed[21]).toBe('> prompt');
    expect(trimmed[23]).toBe('  ● background task');
  });

  it('leaves footer untouched when cursor is on footer, confirmation prompts are shown, or in vim/htop TUIs', () => {
    // 1. Cursor is on the footer row itself
    const cursorOnFooter = [
      ...makeLines(15, 'chat'),
      '  ? for shortcuts', // index 15
    ];
    expect(trimMobileTuiFooterLines(cursorOnFooter, 15)).toEqual(cursorOnFooter);

    // 2. Interactive confirmation prompts (Allow / Deny / Confirm / Esc to cancel / Press Enter / y/n)
    const confirmVariants = [
      'Allow / Deny · ? for shortcuts',
      'Press Enter to confirm · ? for shortcuts',
      'Esc to cancel · ? for shortcuts',
      'Proceed? (y/n) · ? for shortcuts',
      'Approve or Reject · ? for shortcuts',
    ];
    for (const footer of confirmVariants) {
      const lines = [...makeLines(15, 'chat'), footer];
      expect(trimMobileTuiFooterLines(lines, 10)).toEqual(lines);
    }

    // 3. Non-matching TUIs (vim, htop) remain completely untouched
    const vimScreen = [
      ...makeLines(20, 'code'),
      '~',
      '\x1b[7m main.ts [+]                                      20,1           All \x1b[0m',
      '-- NORMAL --',
    ];
    expect(trimMobileTuiFooterLines(vimScreen, 5)).toEqual(vimScreen);

    const htopScreen = [
      ...makeLines(22, 'proc'),
      'F1Help  F2Setup F3SearchF4FilterF5Tree  F6SortByF7Nice -F8Nice +F9Kill  F10Quit',
    ];
    expect(trimMobileTuiFooterLines(htopScreen, 3)).toEqual(htopScreen);

    // 4. Short screens (< 12 rows) remain untouched
    const shortScreen = [...makeLines(10, 'chat'), '  ? for shortcuts'];
    expect(trimMobileTuiFooterLines(shortScreen, 2)).toEqual(shortScreen);
  });
});
