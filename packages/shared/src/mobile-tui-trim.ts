const ANSI_STRIP_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9:;<=>?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;

const SHORTCUT_HINT_RE = /(?:^|\s)\?\s+for\s+shortcuts\b/i;

const VIM_MODE_INDICATOR_RE =
  /(?:--\s*(?:INSERT(?:\s*\([^)]*\))?|NORMAL|VISUAL(?:\s+(?:LINE|BLOCK))?|V-LINE|V-BLOCK|(?:V-)?REPLACE|SELECT|COMMAND)\s*--|^\s*(?:INSERT|NORMAL|VISUAL|V-LINE|V-BLOCK|REPLACE|COMMAND)\s*[│|])/i;

const INTERACTIVE_PROMPT_RE =
  /\b(allow|deny|confirm|proceed|approve|reject|y\/n|yes\/no|esc to cancel|press enter)\b/i;

const FOOTER_DIVIDER_RE = /^\s*[─━═\-–—]{10,}\s*$/;

function stripAnsiPlain(line: string): string {
  return line ? line.replace(ANSI_STRIP_RE, '') : '';
}

function hasVisibleLineText(line: string): boolean {
  return stripAnsiPlain(line).trim().length > 0;
}

/**
 * Trims redundant AI CLI shortcut-hint footer lines (`? for shortcuts`), trailing blank rows,
 * and detached footer separator dividers on mobile alt-screen TUI panes while strictly
 * preserving row indices `0..N-1` so `cursorY` and click-to-cursor SGR coordinates stay exact.
 */
export function trimMobileTuiFooterLines(
  screenLines: string[],
  cursorY: number
): string[] {
  if (screenLines.length < 12) {
    return screenLines;
  }

  let end = screenLines.length;

  // 1. Strip purely empty trailing rows while keeping cursorY inside the visible screen
  while (end > 1 && cursorY < end - 1 && !hasVisibleLineText(screenLines[end - 1])) {
    end -= 1;
  }

  // 2. Check the last remaining visible row for AI CLI shortcut-hint footer
  // Always keep Vim mode indicators (-- INSERT -- / -- NORMAL -- / -- VISUAL -- / -- REPLACE --)
  // so mobile users clearly see their active editing mode and cursor style stays accurate.
  const footerIdx = end - 1;
  if (footerIdx > 0 && cursorY < footerIdx) {
    const footerPlain = stripAnsiPlain(screenLines[footerIdx]);
    if (
      SHORTCUT_HINT_RE.test(footerPlain) &&
      !INTERACTIVE_PROMPT_RE.test(footerPlain) &&
      !VIM_MODE_INDICATOR_RE.test(footerPlain)
    ) {
      // Remove the `? for shortcuts` row
      end -= 1;

      // Strip any newly exposed trailing blank rows while cursorY < idx
      while (end > 1 && cursorY < end - 1 && !hasVisibleLineText(screenLines[end - 1])) {
        end -= 1;
      }

      // If the now-last row is a pure horizontal separator detached from the `>` prompt box
      // (`cursorY < divIdx - 1`, e.g., dividing background tasks from `? for shortcuts`), trim it too.
      // When `cursorY === divIdx - 1` (no tasks block), keep the `────` bottom border of the prompt box.
      const divIdx = end - 1;
      if (
        divIdx > 0 &&
        cursorY < divIdx - 1 &&
        FOOTER_DIVIDER_RE.test(stripAnsiPlain(screenLines[divIdx]))
      ) {
        end -= 1;

        while (end > 1 && cursorY < end - 1 && !hasVisibleLineText(screenLines[end - 1])) {
          end -= 1;
        }
      }
    }
  }

  return end === screenLines.length ? screenLines : screenLines.slice(0, end);
}
