export type TerminalModifierKey = 'ctrl' | 'alt' | 'shift';

export interface TerminalModifierState {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export type TerminalSpecialKey =
  | 'esc'
  | 'tab'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'ctrl_c'
  | 'alt_m';

export interface ApplyModifiersResult {
  data: string;
  consumed: boolean;
}

export const EMPTY_TERMINAL_MODIFIERS: Readonly<TerminalModifierState> = Object.freeze({
  ctrl: false,
  alt: false,
  shift: false,
});

export function hasActiveModifiers(mods: TerminalModifierState): boolean {
  return mods.ctrl || mods.alt || mods.shift;
}

export function toggleTerminalModifier(
  mods: TerminalModifierState,
  mod: TerminalModifierKey,
): TerminalModifierState {
  return {
    ...mods,
    [mod]: !mods[mod],
  };
}

export function clearTerminalModifiers(): TerminalModifierState {
  return { ctrl: false, alt: false, shift: false };
}

export function formatActiveModifiersLabel(mods: TerminalModifierState): string {
  const parts: string[] = [];
  if (mods.ctrl) parts.push('Ctrl');
  if (mods.alt) parts.push('Alt');
  if (mods.shift) parts.push('Shift');
  return parts.join('+');
}

const ARROW_LETTER_MAP: Record<'up' | 'down' | 'left' | 'right', string> = {
  up: 'A',
  down: 'B',
  right: 'C',
  left: 'D',
};

const LETTER_TO_ARROW_KEY: Record<string, 'up' | 'down' | 'left' | 'right'> = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
};

const ARROW_ESCAPE_RE = /^\x1b(?:\[|O)([ABCD])$/;

const SHIFT_SYMBOL_MAP: Record<string, string> = {
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
  '-': '_',
  '=': '+',
  '[': '{',
  ']': '}',
  '\\': '|',
  ';': ':',
  "'": '"',
  ',': '<',
  '.': '>',
  '/': '?',
  '`': '~',
};

/**
 * Maps a single ASCII character to its corresponding control character when Ctrl is held.
 * Returns `null` if the character has no standard VT/xterm Ctrl control-code mapping.
 */
function toCtrlChar(ch: string): string | null {
  const code = ch.charCodeAt(0);
  // [A-Z] -> 0x01..0x1a
  if (code >= 0x41 && code <= 0x5a) {
    return String.fromCharCode(code - 64);
  }
  // [a-z] -> 0x01..0x1a
  if (code >= 0x61 && code <= 0x7a) {
    return String.fromCharCode(code - 96);
  }
  switch (ch) {
    case ' ':
    case '@':
      return '\x00';
    case '[':
      return '\x1b';
    case '\\':
      return '\x1c';
    case ']':
      return '\x1d';
    case '^':
      return '\x1e';
    case '_':
    case '/':
      return '\x1f';
    case '?':
      return '\x7f';
    default:
      return null;
  }
}

function applyShiftToAsciiChar(ch: string): { char: string; applicable: boolean } {
  const code = ch.charCodeAt(0);
  if (code >= 0x61 && code <= 0x7a) {
    return { char: ch.toUpperCase(), applicable: true };
  }
  if (code >= 0x41 && code <= 0x5a) {
    // Already uppercase (e.g. mobile keyboard auto-cap): still consume Shift cleanly
    return { char: ch, applicable: true };
  }
  if (Object.prototype.hasOwnProperty.call(SHIFT_SYMBOL_MAP, ch)) {
    return { char: SHIFT_SYMBOL_MAP[ch], applicable: true };
  }
  // Printable ASCII symbol/space (e.g. already shifted '!' or space): consume cleanly
  if (code >= 0x20 && code <= 0x7e) {
    return { char: ch, applicable: true };
  }
  return { char: ch, applicable: false };
}

function applyModifiersToSingleChar(
  ch: string,
  mods: TerminalModifierState,
): ApplyModifiersResult {
  if (ch === '\t') {
    if (mods.shift && !mods.ctrl) {
      return { data: mods.alt ? '\x1b\x1b[Z' : '\x1b[Z', consumed: true };
    }
    if (mods.alt) {
      return { data: '\x1b\t', consumed: true };
    }
    return { data: '\t', consumed: true };
  }

  if (ch === '\x1b') {
    return { data: mods.alt ? '\x1b\x1b' : '\x1b', consumed: true };
  }

  if (ch === '\r' || ch === '\n') {
    return { data: mods.alt ? `\x1b${ch}` : ch, consumed: true };
  }

  if (mods.ctrl) {
    const ctrlChar = toCtrlChar(ch);
    if (ctrlChar !== null) {
      return {
        data: mods.alt ? `\x1b${ctrlChar}` : ctrlChar,
        consumed: true,
      };
    }
    // Non-mappable Ctrl char (e.g. digit or CJK): only apply Alt if also armed
    if (mods.alt) {
      const shifted = mods.shift ? applyShiftToAsciiChar(ch).char : ch;
      return { data: `\x1b${shifted}`, consumed: true };
    }
    return { data: ch, consumed: false };
  }

  if (mods.shift) {
    const { char: shifted, applicable } = applyShiftToAsciiChar(ch);
    if (mods.alt) {
      return { data: `\x1b${shifted}`, consumed: true };
    }
    if (applicable) {
      return { data: shifted, consumed: true };
    }
    // Non-ASCII character (e.g. Chinese) with Shift-only: leave untouched
    return { data: ch, consumed: false };
  }

  if (mods.alt) {
    return { data: `\x1b${ch}`, consumed: true };
  }

  return { data: ch, consumed: false };
}

/**
 * Maximum length of a single-token ASCII burst (no whitespace/newlines) to which
 * armed modifiers will apply on the first character. Longer strings or strings
 * containing whitespace/newlines are treated as pasted/autocorrected text and
 * passed through untouched so multi-char pastes are never mangled.
 */
const MAX_MODIFIABLE_BURST_LENGTH = 4;

/**
 * Applies armed one-shot terminal modifiers (`Ctrl`, `Alt`, `Shift`) to outgoing
 * terminal input data (from xterm `onData`, mobile soft keyboard, or IME commit).
 *
 * Multi-character input policy:
 * - Plain CSI/SS3 arrow escape sequences (`\x1b[A`..`\x1b[D`, `\x1bOA`..`\x1bOD`)
 *   are upgraded to xterm modified CSI arrows (e.g. `\x1b[1;5D` for Ctrl+Left).
 * - Other escape sequences (including bracketed pastes `\x1b[200~...`) are
 *   passed through untouched (`consumed: false`).
 * - Pasted or multi-word/multi-line text (contains whitespace/newlines, length > 4,
 *   or starts with non-ASCII / surrogate pairs) is passed through untouched
 *   (`consumed: false`) so pasted commands and CJK phrases are never mangled.
 * - Short single-token ASCII bursts (2..4 chars, e.g. rapid mobile keypresses
 *   batched by IME like `'ab'`) apply the armed modifier(s) to the first character
 *   only and preserve the remaining characters (`'ab'` + Ctrl -> `'\x01b'`).
 */
export function applyModifiersToData(
  data: string,
  mods: TerminalModifierState,
): ApplyModifiersResult {
  if (!data || !hasActiveModifiers(mods)) {
    return { data, consumed: false };
  }

  if (data.length === 1) {
    return applyModifiersToSingleChar(data, mods);
  }

  // Upgrade plain arrow escape sequences when modifiers are armed
  const arrowMatch = ARROW_ESCAPE_RE.exec(data);
  if (arrowMatch) {
    const arrowKey = LETTER_TO_ARROW_KEY[arrowMatch[1]];
    return {
      data: encodeSpecialKey(arrowKey, mods),
      consumed: true,
    };
  }

  // Never mangle other escape sequences (including bracketed paste \x1b[200~...)
  if (data.startsWith('\x1b')) {
    return { data, consumed: false };
  }

  // Never mangle pasted/multi-line/multi-word/long text
  if (data.length > MAX_MODIFIABLE_BURST_LENGTH || /\s/.test(data)) {
    return { data, consumed: false };
  }

  // Only apply first-char chord on printable ASCII bursts (never split surrogate pairs or CJK)
  const firstCode = data.charCodeAt(0);
  if (firstCode < 0x20 || firstCode > 0x7e) {
    return { data, consumed: false };
  }

  const first = applyModifiersToSingleChar(data[0], mods);
  if (!first.consumed) {
    return { data, consumed: false };
  }
  return {
    data: first.data + data.slice(1),
    consumed: true,
  };
}

/**
 * Encodes a special mobile keybar action into its ANSI/VT terminal byte sequence.
 *
 * - `esc` -> `\x1b`
 * - `ctrl_c` -> `\x03`
 * - `alt_m` -> `\x1bm`
 * - `tab` -> `\x1b[Z` when `mods?.shift` is set (`\x1b\x1b[Z` if `alt` is also set),
 *   `\x1b\t` when only `mods?.alt` is set, otherwise `\t`
 * - `up` / `down` / `left` / `right`:
 *   - With modifiers: `\x1b[1;<mod><A|B|C|D>` where `mod = 1 + (shift?1:0) + (alt?2:0) + (ctrl?4:0)`
 *   - Without modifiers: `\x1bO<A|B|C|D>` when `appCursorKeys` is true, else `\x1b[<A|B|C|D>`
 */
export function encodeSpecialKey(
  key: TerminalSpecialKey,
  mods?: TerminalModifierState,
  appCursorKeys = false,
): string {
  switch (key) {
    case 'esc':
      return '\x1b';
    case 'ctrl_c':
      return '\x03';
    case 'alt_m':
      return '\x1bm';
    case 'tab':
      if (mods?.shift) {
        return mods.alt ? '\x1b\x1b[Z' : '\x1b[Z';
      }
      if (mods?.alt) {
        return '\x1b\t';
      }
      return '\t';
    case 'up':
    case 'down':
    case 'left':
    case 'right': {
      const dir = ARROW_LETTER_MAP[key];
      const modParam =
        1 +
        (mods?.shift ? 1 : 0) +
        (mods?.alt ? 2 : 0) +
        (mods?.ctrl ? 4 : 0);
      if (modParam > 1) {
        return `\x1b[1;${modParam}${dir}`;
      }
      return `${appCursorKeys ? '\x1bO' : '\x1b['}${dir}`;
    }
  }
}
