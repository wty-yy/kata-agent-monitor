import { describe, expect, it } from 'vitest';
import {
  EMPTY_TERMINAL_MODIFIERS,
  applyModifiersToData,
  clearTerminalModifiers,
  encodeSpecialKey,
  formatActiveModifiersLabel,
  hasActiveModifiers,
  toggleTerminalModifier,
  type TerminalModifierState,
} from '../../web/src/utils/terminal-modifiers.js';

function mods(partial: Partial<TerminalModifierState> = {}): TerminalModifierState {
  return {
    ctrl: false,
    alt: false,
    shift: false,
    ...partial,
  };
}

describe('terminal-modifiers helpers', () => {
  it('toggles, clears, detects, and formats modifier state', () => {
    expect(hasActiveModifiers(EMPTY_TERMINAL_MODIFIERS)).toBe(false);
    expect(formatActiveModifiersLabel(EMPTY_TERMINAL_MODIFIERS)).toBe('');

    const withCtrl = toggleTerminalModifier(EMPTY_TERMINAL_MODIFIERS, 'ctrl');
    expect(withCtrl).toEqual({ ctrl: true, alt: false, shift: false });
    expect(hasActiveModifiers(withCtrl)).toBe(true);
    expect(formatActiveModifiersLabel(withCtrl)).toBe('Ctrl');

    const withCtrlAlt = toggleTerminalModifier(withCtrl, 'alt');
    expect(formatActiveModifiersLabel(withCtrlAlt)).toBe('Ctrl+Alt');

    const withAll = toggleTerminalModifier(withCtrlAlt, 'shift');
    expect(formatActiveModifiersLabel(withAll)).toBe('Ctrl+Alt+Shift');

    const toggleOffCtrl = toggleTerminalModifier(withAll, 'ctrl');
    expect(toggleOffCtrl).toEqual({ ctrl: false, alt: true, shift: true });

    expect(clearTerminalModifiers()).toEqual({ ctrl: false, alt: false, shift: false });
  });
});

describe('applyModifiersToData', () => {
  it('passes through data unchanged when no modifiers are active or data is empty', () => {
    expect(applyModifiersToData('a', EMPTY_TERMINAL_MODIFIERS)).toEqual({
      data: 'a',
      consumed: false,
    });
    expect(applyModifiersToData('', mods({ ctrl: true }))).toEqual({
      data: '',
      consumed: false,
    });
  });

  it('encodes Ctrl + [a-zA-Z] into ASCII 0x01..0x1a', () => {
    for (let i = 0; i < 26; i++) {
      const lower = String.fromCharCode(97 + i);
      const upper = String.fromCharCode(65 + i);
      const expected = String.fromCharCode(i + 1);
      expect(applyModifiersToData(lower, mods({ ctrl: true }))).toEqual({
        data: expected,
        consumed: true,
      });
      expect(applyModifiersToData(upper, mods({ ctrl: true }))).toEqual({
        data: expected,
        consumed: true,
      });
    }
    expect(applyModifiersToData('c', mods({ ctrl: true }))).toEqual({
      data: '\x03',
      consumed: true,
    });
    expect(applyModifiersToData('z', mods({ ctrl: true }))).toEqual({
      data: '\x1a',
      consumed: true,
    });
  });

  it('encodes Ctrl punctuation and space control characters', () => {
    expect(applyModifiersToData(' ', mods({ ctrl: true }))).toEqual({
      data: '\x00',
      consumed: true,
    });
    expect(applyModifiersToData('@', mods({ ctrl: true }))).toEqual({
      data: '\x00',
      consumed: true,
    });
    expect(applyModifiersToData('[', mods({ ctrl: true }))).toEqual({
      data: '\x1b',
      consumed: true,
    });
    expect(applyModifiersToData('\\', mods({ ctrl: true }))).toEqual({
      data: '\x1c',
      consumed: true,
    });
    expect(applyModifiersToData(']', mods({ ctrl: true }))).toEqual({
      data: '\x1d',
      consumed: true,
    });
    expect(applyModifiersToData('^', mods({ ctrl: true }))).toEqual({
      data: '\x1e',
      consumed: true,
    });
    expect(applyModifiersToData('_', mods({ ctrl: true }))).toEqual({
      data: '\x1f',
      consumed: true,
    });
    expect(applyModifiersToData('/', mods({ ctrl: true }))).toEqual({
      data: '\x1f',
      consumed: true,
    });
    expect(applyModifiersToData('?', mods({ ctrl: true }))).toEqual({
      data: '\x7f',
      consumed: true,
    });
  });

  it('encodes Alt and Ctrl+Alt combinations', () => {
    expect(applyModifiersToData('m', mods({ alt: true }))).toEqual({
      data: '\x1bm',
      consumed: true,
    });
    expect(applyModifiersToData('M', mods({ alt: true }))).toEqual({
      data: '\x1bM',
      consumed: true,
    });
    expect(applyModifiersToData('a', mods({ ctrl: true, alt: true }))).toEqual({
      data: '\x1b\x01',
      consumed: true,
    });
    expect(applyModifiersToData('c', mods({ ctrl: true, alt: true }))).toEqual({
      data: '\x1b\x03',
      consumed: true,
    });
    expect(applyModifiersToData('m', mods({ alt: true, shift: true }))).toEqual({
      data: '\x1bM',
      consumed: true,
    });
  });

  it('encodes Shift + letter, Shift + punctuation, and Shift + Tab', () => {
    expect(applyModifiersToData('a', mods({ shift: true }))).toEqual({
      data: 'A',
      consumed: true,
    });
    expect(applyModifiersToData('A', mods({ shift: true }))).toEqual({
      data: 'A',
      consumed: true,
    });
    expect(applyModifiersToData('1', mods({ shift: true }))).toEqual({
      data: '!',
      consumed: true,
    });
    expect(applyModifiersToData('\t', mods({ shift: true }))).toEqual({
      data: '\x1b[Z',
      consumed: true,
    });
    expect(applyModifiersToData('\t', mods({ shift: true, alt: true }))).toEqual({
      data: '\x1b\x1b[Z',
      consumed: true,
    });
    expect(applyModifiersToData('\t', mods({ alt: true }))).toEqual({
      data: '\x1b\t',
      consumed: true,
    });
  });

  it('upgrades plain arrow escape sequences when modifiers are armed', () => {
    expect(applyModifiersToData('\x1b[D', mods({ ctrl: true }))).toEqual({
      data: '\x1b[1;5D',
      consumed: true,
    });
    expect(applyModifiersToData('\x1bOA', mods({ shift: true }))).toEqual({
      data: '\x1b[1;2A',
      consumed: true,
    });
    expect(applyModifiersToData('\x1b[C', mods({ alt: true }))).toEqual({
      data: '\x1b[1;3C',
      consumed: true,
    });
  });

  it('handles multi-char mobile IME bursts safely without mangling pasted or CJK text', () => {
    // Short single-token ASCII burst (e.g. rapid mobile keypress batch): apply to first char only
    expect(applyModifiersToData('ab', mods({ ctrl: true }))).toEqual({
      data: '\x01b',
      consumed: true,
    });
    expect(applyModifiersToData('ms', mods({ alt: true }))).toEqual({
      data: '\x1bms',
      consumed: true,
    });
    expect(applyModifiersToData('hi', mods({ shift: true }))).toEqual({
      data: 'Hi',
      consumed: true,
    });

    // Multi-word / multi-line / long pasted text must NEVER be mangled
    expect(applyModifiersToData('git status', mods({ ctrl: true }))).toEqual({
      data: 'git status',
      consumed: false,
    });
    expect(applyModifiersToData('echo hi\n', mods({ alt: true }))).toEqual({
      data: 'echo hi\n',
      consumed: false,
    });
    expect(applyModifiersToData('https://example.com', mods({ ctrl: true }))).toEqual({
      data: 'https://example.com',
      consumed: false,
    });

    // Bracketed paste sequence must NEVER be mangled
    const bracketed = '\x1b[200~hello\x1b[201~';
    expect(applyModifiersToData(bracketed, mods({ alt: true }))).toEqual({
      data: bracketed,
      consumed: false,
    });

    // Non-ASCII / CJK / emoji input must not be corrupted or split mid-surrogate
    expect(applyModifiersToData('你好', mods({ ctrl: true }))).toEqual({
      data: '你好',
      consumed: false,
    });
    expect(applyModifiersToData('你', mods({ shift: true }))).toEqual({
      data: '你',
      consumed: false,
    });
    expect(applyModifiersToData('😀', mods({ ctrl: true }))).toEqual({
      data: '😀',
      consumed: false,
    });
    // Non-mappable Ctrl single char does not corrupt input
    expect(applyModifiersToData('5', mods({ ctrl: true }))).toEqual({
      data: '5',
      consumed: false,
    });
  });
});

describe('encodeSpecialKey', () => {
  it('encodes esc, ctrl_c, alt_m, and tab keys', () => {
    expect(encodeSpecialKey('esc')).toBe('\x1b');
    expect(encodeSpecialKey('ctrl_c')).toBe('\x03');
    expect(encodeSpecialKey('alt_m')).toBe('\x1bm');
    expect(encodeSpecialKey('tab')).toBe('\t');
    expect(encodeSpecialKey('tab', mods({ shift: true }))).toBe('\x1b[Z');
    expect(encodeSpecialKey('tab', mods({ alt: true }))).toBe('\x1b\t');
  });

  it('encodes plain arrows in normal and application cursor key modes', () => {
    expect(encodeSpecialKey('up')).toBe('\x1b[A');
    expect(encodeSpecialKey('down')).toBe('\x1b[B');
    expect(encodeSpecialKey('right')).toBe('\x1b[C');
    expect(encodeSpecialKey('left')).toBe('\x1b[D');

    expect(encodeSpecialKey('up', undefined, true)).toBe('\x1bOA');
    expect(encodeSpecialKey('down', undefined, true)).toBe('\x1bOB');
    expect(encodeSpecialKey('right', undefined, true)).toBe('\x1bOC');
    expect(encodeSpecialKey('left', undefined, true)).toBe('\x1bOD');
  });

  it('encodes modified arrows using xterm CSI modifier parameters (2..8)', () => {
    // 1 + shift(1) = 2
    expect(encodeSpecialKey('up', mods({ shift: true }))).toBe('\x1b[1;2A');
    // 1 + alt(2) = 3
    expect(encodeSpecialKey('right', mods({ alt: true }))).toBe('\x1b[1;3C');
    // 1 + shift(1) + alt(2) = 4
    expect(encodeSpecialKey('down', mods({ shift: true, alt: true }))).toBe('\x1b[1;4B');
    // 1 + ctrl(4) = 5
    expect(encodeSpecialKey('left', mods({ ctrl: true }))).toBe('\x1b[1;5D');
    // 1 + shift(1) + ctrl(4) = 6
    expect(encodeSpecialKey('up', mods({ ctrl: true, shift: true }))).toBe('\x1b[1;6A');
    // 1 + alt(2) + ctrl(4) = 7
    expect(encodeSpecialKey('down', mods({ ctrl: true, alt: true }))).toBe('\x1b[1;7B');
    // 1 + shift(1) + alt(2) + ctrl(4) = 8
    expect(
      encodeSpecialKey('right', mods({ ctrl: true, alt: true, shift: true })),
    ).toBe('\x1b[1;8C');
    // Modified arrows always use CSI even when appCursorKeys=true
    expect(encodeSpecialKey('left', mods({ ctrl: true }), true)).toBe('\x1b[1;5D');
  });
});
