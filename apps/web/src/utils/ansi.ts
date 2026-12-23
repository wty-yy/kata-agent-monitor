import type { ITheme } from '@xterm/xterm';

export type TerminalThemeMode = 'dark' | 'light';

export interface TerminalPalette {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  ansi: readonly string[]; // 16 standard + bright colors
}

/** Crisp High-Contrast Dark Terminal Palette (GitHub Dark #0D1117) */
export const DARK_TERMINAL_PALETTE: TerminalPalette = {
  background: '#0D1117',
  foreground: '#E6EDF3',
  cursor: '#58A6FF',
  cursorAccent: '#0D1117',
  selectionBackground: 'rgba(56, 139, 253, 0.35)',
  ansi: [
    '#484F58', // 0 black
    '#FF7B72', // 1 red
    '#3FB950', // 2 green
    '#D29922', // 3 yellow
    '#58A6FF', // 4 blue
    '#BC8CFF', // 5 magenta
    '#39C5CF', // 6 cyan
    '#B1BAC4', // 7 white
    '#6E7681', // 8 brightBlack
    '#FFA198', // 9 brightRed
    '#56D364', // 10 brightGreen
    '#E3B341', // 11 brightYellow
    '#79C0FF', // 12 brightBlue
    '#D2A8FF', // 13 brightMagenta
    '#56D4DD', // 14 brightCyan
    '#F0F6FC', // 15 brightWhite
  ],
};

/** Calibrated High-Contrast Light Terminal Palette (#FBFCFE ground) */
export const LIGHT_TERMINAL_PALETTE: TerminalPalette = {
  background: '#FBFCFE',
  foreground: '#0F172A',
  cursor: '#2563EB',
  cursorAccent: '#FBFCFE',
  selectionBackground: 'rgba(37, 99, 235, 0.20)',
  ansi: [
    '#0F172A', // 0 black
    '#DC2626', // 1 red
    '#059669', // 2 green
    '#B45309', // 3 yellow
    '#2563EB', // 4 blue
    '#7C3AED', // 5 magenta
    '#0891B2', // 6 cyan
    '#475569', // 7 white (legible dark slate on light bg)
    '#64748B', // 8 brightBlack
    '#E11D48', // 9 brightRed
    '#16A34A', // 10 brightGreen
    '#CA8A04', // 11 brightYellow
    '#1D4ED8', // 12 brightBlue
    '#9333EA', // 13 brightMagenta
    '#0E7490', // 14 brightCyan
    '#334155', // 15 brightWhite (high contrast on light bg)
  ],
};

export function getTerminalPalette(mode: TerminalThemeMode): TerminalPalette {
  return mode === 'dark' ? DARK_TERMINAL_PALETTE : LIGHT_TERMINAL_PALETTE;
}

export function getXtermTheme(mode: TerminalThemeMode): ITheme {
  const p = getTerminalPalette(mode);
  return {
    background: p.background,
    foreground: p.foreground,
    cursor: p.cursor,
    cursorAccent: p.cursorAccent,
    selectionBackground: p.selectionBackground,
    black: p.ansi[0],
    red: p.ansi[1],
    green: p.ansi[2],
    yellow: p.ansi[3],
    blue: p.ansi[4],
    magenta: p.ansi[5],
    cyan: p.ansi[6],
    white: p.ansi[7],
    brightBlack: p.ansi[8],
    brightRed: p.ansi[9],
    brightGreen: p.ansi[10],
    brightYellow: p.ansi[11],
    brightBlue: p.ansi[12],
    brightMagenta: p.ansi[13],
    brightCyan: p.ansi[14],
    brightWhite: p.ansi[15],
  };
}

export interface AnsiSpan {
  text: string;
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  hidden?: boolean;
}

type ColorSpec =
  | { kind: 'ansi'; index: number }
  | { kind: 'cube256'; index: number }
  | { kind: 'gray256'; index: number }
  | { kind: 'rgb'; r: number; g: number; b: number };

interface SgrState {
  fg: ColorSpec | null;
  bg: ColorSpec | null;
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  inverse: boolean;
  hidden: boolean;
  strikethrough: boolean;
}

function defaultState(): SgrState {
  return {
    fg: null,
    bg: null,
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    inverse: false,
    hidden: false,
    strikethrough: false,
  };
}

function clampByte(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(255, Math.round(v)));
}

function rgbToHex(r: number, g: number, b: number): string {
  return (
    '#' +
    clampByte(r).toString(16).padStart(2, '0') +
    clampByte(g).toString(16).padStart(2, '0') +
    clampByte(b).toString(16).padStart(2, '0')
  );
}

function relativeLuminance(r: number, g: number, b: number): number {
  const srgb = [r, g, b].map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * srgb[0] + 0.7152 * srgb[1] + 0.0722 * srgb[2];
}

/**
 * In Light Terminal mode, dark-themed TUIs often emit pale RGB/256 foregrounds
 * (e.g. #e2e8f0 or gray-250) on default canvas background. Darken overly bright
 * foregrounds gently ONLY when background is default so explicit colored bars
 * (e.g. white text on dark blue status bar) keep their true colors untouched!
 */
function calibrateLightFg(r: number, g: number, b: number): string {
  const lum = relativeLuminance(r, g, b);
  if (lum > 0.56) {
    const scale = 0.42;
    return rgbToHex(r * scale, g * scale, b * scale);
  }
  return rgbToHex(r, g, b);
}

function make256Spec(n: number): ColorSpec {
  const clamped = Math.max(0, Math.min(255, Math.floor(n)));
  if (clamped < 16) return { kind: 'ansi', index: clamped };
  if (clamped < 232) return { kind: 'cube256', index: clamped };
  return { kind: 'gray256', index: clamped };
}

function resolveColorSpec(
  spec: ColorSpec | null,
  mode: TerminalThemeMode,
  calibrateOnLightDefaultBg: boolean,
): string | undefined {
  if (!spec) return undefined;
  const palette = getTerminalPalette(mode);
  switch (spec.kind) {
    case 'ansi':
      return palette.ansi[spec.index];
    case 'cube256': {
      const idx = spec.index - 16;
      const bIdx = idx % 6;
      const gIdx = Math.floor(idx / 6) % 6;
      const rIdx = Math.floor(idx / 36);
      const levels = [0, 95, 135, 175, 215, 255];
      const r = levels[rIdx];
      const g = levels[gIdx];
      const b = levels[bIdx];
      return calibrateOnLightDefaultBg ? calibrateLightFg(r, g, b) : rgbToHex(r, g, b);
    }
    case 'gray256': {
      const gray = 8 + (spec.index - 232) * 10;
      if (calibrateOnLightDefaultBg) {
        const inverted = 255 - gray;
        const clamped = Math.min(135, Math.max(24, inverted));
        return rgbToHex(clamped, clamped, clamped);
      }
      return rgbToHex(gray, gray, gray);
    }
    case 'rgb':
      return calibrateOnLightDefaultBg
        ? calibrateLightFg(spec.r, spec.g, spec.b)
        : rgbToHex(spec.r, spec.g, spec.b);
  }
}

function applySgrParams(rawParams: string, state: SgrState): void {
  if (!rawParams || rawParams.trim() === '') {
    Object.assign(state, defaultState());
    return;
  }

  const tokens = rawParams.split(';');
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];

    // Handle colon-delimited subparameters (e.g. 38:2::r:g:b or 38:5:n)
    if (tok.includes(':')) {
      const sub = tok.split(':').map((s) => (s === '' ? NaN : Number.parseInt(s, 10)));
      const head = sub[0];
      if (head === 38 || head === 48) {
        const isFg = head === 38;
        const kind = sub[1];
        if (kind === 5 && Number.isFinite(sub[2])) {
          const spec = make256Spec(sub[2]);
          if (isFg) state.fg = spec;
          else state.bg = spec;
        } else if (kind === 2) {
          const hasCs = sub.length >= 6;
          const r = hasCs ? sub[3] : sub[2];
          const g = hasCs ? sub[4] : sub[3];
          const b = hasCs ? sub[5] : sub[4];
          if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
            const spec: ColorSpec = {
              kind: 'rgb',
              r: clampByte(r),
              g: clampByte(g),
              b: clampByte(b),
            };
            if (isFg) state.fg = spec;
            else state.bg = spec;
          }
        }
      }
      i++;
      continue;
    }

    const code = tok === '' ? 0 : Number.parseInt(tok, 10);
    if (!Number.isFinite(code)) {
      i++;
      continue;
    }

    if (code === 0) {
      Object.assign(state, defaultState());
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 3) {
      state.italic = true;
    } else if (code === 4) {
      state.underline = true;
    } else if (code === 7) {
      state.inverse = true;
    } else if (code === 8) {
      state.hidden = true;
    } else if (code === 9) {
      state.strikethrough = true;
    } else if (code === 21 || code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 23) {
      state.italic = false;
    } else if (code === 24) {
      state.underline = false;
    } else if (code === 27) {
      state.inverse = false;
    } else if (code === 28) {
      state.hidden = false;
    } else if (code === 29) {
      state.strikethrough = false;
    } else if (code >= 30 && code <= 37) {
      state.fg = { kind: 'ansi', index: code - 30 };
    } else if (code === 39) {
      state.fg = null;
    } else if (code >= 40 && code <= 47) {
      state.bg = { kind: 'ansi', index: code - 40 };
    } else if (code === 49) {
      state.bg = null;
    } else if (code >= 90 && code <= 97) {
      state.fg = { kind: 'ansi', index: code - 90 + 8 };
    } else if (code >= 100 && code <= 107) {
      state.bg = { kind: 'ansi', index: code - 100 + 8 };
    } else if (code === 38 || code === 48) {
      const isFg = code === 38;
      const modeCode = Number.parseInt(tokens[i + 1] ?? '', 10);
      if (modeCode === 5 && i + 2 < tokens.length) {
        const idx = Number.parseInt(tokens[i + 2] ?? '0', 10);
        const spec = make256Spec(idx);
        if (isFg) state.fg = spec;
        else state.bg = spec;
        i += 2;
      } else if (modeCode === 2 && i + 4 < tokens.length) {
        const r = clampByte(Number.parseInt(tokens[i + 2] ?? '0', 10));
        const g = clampByte(Number.parseInt(tokens[i + 3] ?? '0', 10));
        const b = clampByte(Number.parseInt(tokens[i + 4] ?? '0', 10));
        const spec: ColorSpec = { kind: 'rgb', r, g, b };
        if (isFg) state.fg = spec;
        else state.bg = spec;
        i += 4;
      }
    }

    i++;
  }
}

function buildSpan(text: string, state: SgrState, mode: TerminalThemeMode): AnsiSpan {
  const palette = getTerminalPalette(mode);
  const calibrateFg = mode === 'light' && state.bg === null && !state.inverse;
  let fg = resolveColorSpec(state.fg, mode, calibrateFg);
  let bg = resolveColorSpec(state.bg, mode, false);

  if (state.inverse) {
    const resolvedFg = fg ?? palette.foreground;
    const resolvedBg = bg ?? palette.background;
    fg = resolvedBg;
    bg = resolvedFg;
  }

  return {
    text,
    fg,
    bg,
    bold: state.bold || undefined,
    dim: state.dim || undefined,
    italic: state.italic || undefined,
    underline: state.underline || undefined,
    strikethrough: state.strikethrough || undefined,
    hidden: state.hidden || undefined,
  };
}

/**
 * Matches ANSI sequences:
 * 1) OSC sequences: ESC ] ... (BEL | ESC \)
 * 2) CSI sequences: ESC [ [0-?]* [ -/]* [@-~]
 * 3) 2-byte / charset ESC sequences: ESC (X, ESC )X, ESC =, ESC >, etc.
 */
const ANSI_TOKEN_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[([0-9:;?]*)([A-Za-z@`])|\x1b[()][0-9A-Za-z]|\x1b[@-Z\\-_]/g;

/**
 * Pure XSS-safe ANSI SGR parser returning per-line arrays of styled spans.
 * Never returns HTML strings — callers render React <span> nodes directly.
 */
export function parseAnsiToLines(input: string, mode: TerminalThemeMode): AnsiSpan[][] {
  if (!input) return [];

  const normalized = input.replace(/\r\n/g, '\n').replace(/\r/g, '');
  const state = defaultState();
  const lines: AnsiSpan[][] = [[]];

  const pushText = (chunk: string) => {
    if (!chunk) return;
    const parts = chunk.split('\n');
    for (let idx = 0; idx < parts.length; idx++) {
      const part = parts[idx];
      if (part.length > 0) {
        const currentLine = lines[lines.length - 1];
        const span = buildSpan(part, state, mode);
        const prev = currentLine[currentLine.length - 1];
        if (
          prev &&
          prev.fg === span.fg &&
          prev.bg === span.bg &&
          prev.bold === span.bold &&
          prev.dim === span.dim &&
          prev.italic === span.italic &&
          prev.underline === span.underline &&
          prev.strikethrough === span.strikethrough &&
          prev.hidden === span.hidden
        ) {
          prev.text += span.text;
        } else {
          currentLine.push(span);
        }
      }
      if (idx < parts.length - 1) {
        lines.push([]);
      }
    }
  };

  ANSI_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = ANSI_TOKEN_RE.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushText(normalized.slice(lastIndex, match.index));
    }
    const csiParams = match[1];
    const csiCmd = match[2];
    if (csiCmd === 'm' && csiParams !== undefined) {
      applySgrParams(csiParams, state);
    }
    lastIndex = ANSI_TOKEN_RE.lastIndex;
  }

  if (lastIndex < normalized.length) {
    pushText(normalized.slice(lastIndex));
  }

  while (lines.length > 1 && lines[lines.length - 1].length === 0) {
    lines.pop();
  }

  return lines;
}
