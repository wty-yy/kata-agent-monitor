const BRACKETED_PASTE_MARKER_RE = /\x1b\[20[01]~/g;

// ASCII control characters excluding TAB (\x09), LF (\x0a), and CR (\x0d).
// Blocks ESC (\x1b), Ctrl+C/D/Z, Backspace (\x7f), arrow/F-keys, SGR/X10 mouse
// sequences, and already-wrapped bracketed paste payloads.
const CONTROL_OR_ANSI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export const ATOMIC_PASTE_NON_ASCII_THRESHOLD = 12;
export const ATOMIC_PASTE_UTF8_BYTE_THRESHOLD = 64;
export const MAX_ATOMIC_PASTE_CHARS = 262_144;

export interface AtomicPasteOptions {
  /**
   * Treat any `\n` or `\r` (even a single trailing newline) as atomic paste.
   * Used by HTTP `sendText()` where submission (`Enter`) is handled separately.
   */
  allowBareLineBreak?: boolean;
}

/**
 * Strips embedded bracketed-paste escape markers (`\x1b[200~` / `\x1b[201~`)
 * so pasted text can never prematurely terminate or inject bracketed paste mode.
 */
export function sanitizePasteText(text: string): string {
  if (!text) return '';
  let cleaned = text;
  while (BRACKETED_PASTE_MARKER_RE.test(cleaned)) {
    BRACKETED_PASTE_MARKER_RE.lastIndex = 0;
    cleaned = cleaned.replace(BRACKETED_PASTE_MARKER_RE, '');
  }
  BRACKETED_PASTE_MARKER_RE.lastIndex = 0;
  return cleaned;
}

/**
 * Prepares arbitrary clipboard/bulk text for `tmux load-buffer` + `paste-buffer -d -p`
 * (without `-r`), which translates every LF (`\n`) to CR (`\r`) cleanly.
 * Normalizing `\r\n` and bare `\r` to `\n` prevents `\r\n` -> `\r\r` double blank lines.
 */
export function normalizePasteForTmux(text: string): string {
  return sanitizePasteText(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Two-tier input classifier:
 * - Tier 1 (`false`): fast interactive typing (short ASCII/CJK <= 12 non-ASCII chars & <= 64 UTF-8 bytes,
 *   Enter `\r`, Ctrl+*, Backspace, ESC/ANSI, SGR/X10 mouse sequences).
 * - Tier 2 (`true`): multiline text or bulk text bursts (> 12 non-ASCII code points or > 64 UTF-8 bytes)
 *   without control/ESC bytes, delivered atomically via bracketed paste.
 */
export function shouldUseAtomicPaste(
  text: string,
  opts?: AtomicPasteOptions
): boolean {
  if (!text) return false;

  // Never classify control keys, ESC/ANSI sequences, mouse reports, or already-bracketed payloads as paste
  if (CONTROL_OR_ANSI_RE.test(text)) {
    return false;
  }

  // Multiline check
  if (opts?.allowBareLineBreak) {
    if (text.includes('\n') || text.includes('\r')) {
      return true;
    }
  } else {
    // Enter in xterm.js is always `\r`; single `\n` is Ctrl+J
    if (text.includes('\n') && text.length > 1) {
      return true;
    }
    // Internal `\r` inside non-empty text (e.g. `a\rb`) is multiline; trailing `\r` (`ls\r`) or bare `\r`/`\r\r` stays Tier 1
    const crIdx = text.indexOf('\r');
    if (crIdx !== -1 && crIdx < text.length - 1 && /[^\r\n]/.test(text)) {
      return true;
    }
  }

  // Size check: count non-ASCII Unicode code points (handling UTF-16 surrogate pairs) and UTF-8 bytes
  let nonAscii = 0;
  let utf8Bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      utf8Bytes += 1;
    } else if (code <= 0x7ff) {
      nonAscii += 1;
      utf8Bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        nonAscii += 1;
        utf8Bytes += 4;
        i += 1;
      } else {
        nonAscii += 1;
        utf8Bytes += 3;
      }
    } else {
      nonAscii += 1;
      utf8Bytes += 3;
    }

    if (
      nonAscii > ATOMIC_PASTE_NON_ASCII_THRESHOLD ||
      utf8Bytes > ATOMIC_PASTE_UTF8_BYTE_THRESHOLD
    ) {
      return true;
    }
  }

  return false;
}
