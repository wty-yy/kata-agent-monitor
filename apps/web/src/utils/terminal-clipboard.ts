import type { IBufferRange, Terminal } from '@xterm/xterm';
import {
  computePromptCutAction,
  extractReflowAwareSelection,
  resolveVisualRowMappingAtBufferRow,
  type PromptCutAction,
  type VisualRowMapping,
} from '@agent-monitor/shared';
import { api } from './api';
import { tGlobal } from '../i18n';

/**
 * Returns the currently selected terminal text, rejoining any soft-wrapped visual rows
 * introduced by zoomed/narrow viewport reflow (`adaptAnsiLinesToCols`) so copied commands
 * and file paths stay unbroken without spurious `\n` characters.
 */
export function getTerminalSelectionText(
  term: Terminal,
  visualRowMap?: readonly VisualRowMapping[] | null,
): string {
  const raw = term.getSelection();
  if (!raw || !visualRowMap || visualRowMap.length === 0) {
    return raw;
  }
  const pos = term.getSelectionPosition();
  if (!pos) {
    return raw;
  }
  return extractReflowAwareSelection(term.buffer.active, pos, visualRowMap, raw);
}

export function isLoopbackBrowserHost(): boolean {
  if (typeof window === 'undefined') return false;
  const h = (window.location.hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

const DIRECT_CLIPBOARD_SAFE_BYTES = 2.5 * 1024 * 1024;
const MAX_UPLOAD_IMAGE_BYTES = 24 * 1024 * 1024;
const MAX_CANVAS_EDGE = 8192;

function readFileAsBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image blob'));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

function loadImageElement(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode image'));
    };
    img.src = url;
  });
}

const SUPPORTED_UPLOAD_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
]);

const IMAGE_FILE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp|heic|heif|avif|tiff?|svg)$/i;

/**
 * Checks whether a Blob/File is an image, handling mobile browsers (Android/iOS) that
 * occasionally leave `file.type` empty when returning photos from system pickers.
 */
export function isLikelyImageFile(file: Blob): boolean {
  const mime = (file.type || '').trim().toLowerCase();
  if (mime.startsWith('image/')) return true;
  if ('name' in file && typeof (file as File).name === 'string') {
    return IMAGE_FILE_EXT_RE.test((file as File).name);
  }
  return false;
}

/**
 * Normalizes a raw browser MIME string into a backend-supported MIME type when natively
 * compatible, or `null` when Canvas transcoding (e.g. HEIC / HEIF / AVIF / unknown) is required.
 */
export function normalizeNativeImageMime(rawMime: string): string | null {
  const lower = (rawMime || '').trim().toLowerCase();
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
  if (SUPPORTED_UPLOAD_IMAGE_MIMES.has(lower)) return lower;
  return null;
}

/**
 * Compresses oversized images (> 2.5 MiB) and transcodes non-standard mobile formats
 * (HEIC / HEIF / AVIF / unknown MIME) into crisp JPEG in-browser so X11 `xclip` stays
 * strictly inside single-shot transfer bounds (< 4 MiB, avoiding `xclip 0.13` INCR deadlock
 * and `signal: killed` in `agy`) and remote uploads stay fast.
 * Keeps full original resolution on the first pass (e.g. a 4.2 MiB 2560x7624 PNG becomes ~1.6 MiB JPEG).
 */
async function prepareImageForPaste(
  file: Blob,
  targetMaxBytes = DIRECT_CLIPBOARD_SAFE_BYTES,
): Promise<{ blob: Blob; mimeType: string; compressed: boolean }> {
  const nativeMime = normalizeNativeImageMime(file.type || '');
  const needsTranscode = nativeMime === null;

  if (
    !needsTranscode &&
    (file.size <= targetMaxBytes || nativeMime === 'image/gif' || typeof document === 'undefined')
  ) {
    return { blob: file, mimeType: nativeMime, compressed: false };
  }

  if (typeof document === 'undefined') {
    if (nativeMime) {
      return { blob: file, mimeType: nativeMime, compressed: false };
    }
    throw new Error('UNSUPPORTED_IMAGE_FORMAT');
  }

  let source: ImageBitmap | HTMLImageElement | null = null;
  let origWidth = 0;
  let origHeight = 0;
  try {
    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(file);
        source = bmp;
        origWidth = bmp.width;
        origHeight = bmp.height;
      } catch {
        // Fallback to <img> element (handles some iOS/Android HEIC/EXIF decoders better than createImageBitmap)
        const img = await loadImageElement(file);
        source = img;
        origWidth = img.naturalWidth || img.width;
        origHeight = img.naturalHeight || img.height;
      }
    } else {
      const img = await loadImageElement(file);
      source = img;
      origWidth = img.naturalWidth || img.width;
      origHeight = img.naturalHeight || img.height;
    }
  } catch {
    if (!needsTranscode && nativeMime) {
      return { blob: file, mimeType: nativeMime, compressed: false };
    }
    throw new Error('UNSUPPORTED_IMAGE_FORMAT');
  }

  if (origWidth <= 0 || origHeight <= 0) {
    if (source && 'close' in source) source.close();
    if (!needsTranscode && nativeMime) {
      return { blob: file, mimeType: nativeMime, compressed: false };
    }
    throw new Error('UNSUPPORTED_IMAGE_FORMAT');
  }

  const attempts: Array<{ maxEdge: number; quality: number }> = [
    { maxEdge: MAX_CANVAS_EDGE, quality: 0.9 },
    { maxEdge: MAX_CANVAS_EDGE, quality: 0.8 },
    { maxEdge: 4096, quality: 0.85 },
    { maxEdge: 3072, quality: 0.82 },
    { maxEdge: 2048, quality: 0.78 },
  ];

  let bestBlob: Blob | null = null;
  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (!needsTranscode && nativeMime) {
        return { blob: file, mimeType: nativeMime, compressed: false };
      }
      throw new Error('UNSUPPORTED_IMAGE_FORMAT');
    }

    let lastW = 0;
    let lastH = 0;
    for (const step of attempts) {
      const longest = Math.max(origWidth, origHeight);
      const scale = longest > step.maxEdge ? step.maxEdge / longest : 1;
      const w = Math.max(1, Math.round(origWidth * scale));
      const h = Math.max(1, Math.round(origHeight * scale));

      if (w !== lastW || h !== lastH) {
        canvas.width = w;
        canvas.height = h;
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(source, 0, 0, w, h);
        lastW = w;
        lastH = h;
      }

      const encoded = await canvasToBlob(canvas, 'image/jpeg', step.quality);
      if (!encoded || encoded.size === 0) continue;
      if (!bestBlob || encoded.size < bestBlob.size) {
        bestBlob = encoded;
      }
      if (encoded.size <= targetMaxBytes) {
        return { blob: encoded, mimeType: 'image/jpeg', compressed: true };
      }
    }
  } finally {
    if (source && 'close' in source) {
      source.close();
    }
  }

  if (bestBlob && (needsTranscode || bestBlob.size < file.size)) {
    return { blob: bestBlob, mimeType: 'image/jpeg', compressed: true };
  }
  if (!needsTranscode && nativeMime) {
    return { blob: file, mimeType: nativeMime, compressed: false };
  }
  throw new Error('UNSUPPORTED_IMAGE_FORMAT');
}

/**
 * Prepares an image Blob/File for JSON upload (`mimeType` + `dataBase64`), automatically
 * transcoding mobile formats (HEIC/AVIF) and compressing oversized images (> 2.5 MiB).
 */
export async function prepareImageUploadPayload(
  file: Blob,
  targetMaxBytes = DIRECT_CLIPBOARD_SAFE_BYTES,
): Promise<{ mimeType: string; dataBase64: string; compressed: boolean; sizeBytes: number }> {
  const prepared = await prepareImageForPaste(file, targetMaxBytes);
  if (prepared.blob.size > MAX_UPLOAD_IMAGE_BYTES) {
    throw new Error('IMAGE_TOO_LARGE');
  }
  const dataBase64 = await readFileAsBase64(prepared.blob);
  if (!dataBase64) {
    throw new Error('IMAGE_READ_FAILED');
  }
  return {
    mimeType: prepared.mimeType,
    dataBase64,
    compressed: prepared.compressed,
    sizeBytes: prepared.blob.size,
  };
}

export interface PasteImageOutcome {
  ok: boolean;
  mode?: 'clipboard' | 'path';
  path?: string;
  compressed?: boolean;
  error?: string;
}

/**
 * Pastes or uploads an image into a tmux pane:
 * - For clipboard pastes on localhost targeting the local host with a normal-sized image (<= 2.5 MiB):
 *   directly sends raw Ctrl+V (`\x16`) so CLIs like `agy` / `claude` attach the OS clipboard image natively.
 * - For file uploads (`source === 'upload'`), oversized images (> 2.5 MiB), remote SSH hosts,
 *   or non-loopback browsers (LAN / VPN / phone): automatically transcodes/compresses in-browser
 *   and uploads via `/api/panes/:paneKey/paste-image`.
 */
export async function pasteImageToPane(
  pane: { key: string; hostId: string },
  file: Blob,
  sendRawCtrlV: () => void,
  onFeedback?: (label: string) => void,
  options?: {
    source?: 'clipboard' | 'upload';
    progressSuffix?: string;
    silentSuccess?: boolean;
  },
): Promise<PasteImageOutcome> {
  const source = options?.source ?? 'clipboard';
  const suffix = options?.progressSuffix ?? '';
  const isUpload = source === 'upload';

  if (
    source === 'clipboard' &&
    pane.hostId === 'local' &&
    isLoopbackBrowserHost() &&
    file.size <= DIRECT_CLIPBOARD_SAFE_BYTES &&
    normalizeNativeImageMime(file.type || '') !== null
  ) {
    sendRawCtrlV();
    if (!options?.silentSuccess) {
      onFeedback?.(tGlobal('term.pasteImageDone'));
    }
    return { ok: true, mode: 'clipboard', compressed: false };
  }

  onFeedback?.(
    file.size > DIRECT_CLIPBOARD_SAFE_BYTES
      ? tGlobal(isUpload ? 'term.optimizingUploadImage' : 'term.optimizingPasteImage', { suffix })
      : tGlobal(isUpload ? 'term.uploadingImage' : 'term.pastingImage', { suffix }),
  );
  try {
    const payload = await prepareImageUploadPayload(file, DIRECT_CLIPBOARD_SAFE_BYTES);
    const res = await api.pasteImage(pane.key, {
      mimeType: payload.mimeType,
      dataBase64: payload.dataBase64,
    });
    if (!options?.silentSuccess) {
      if (res.mode === 'path') {
        onFeedback?.(tGlobal(isUpload ? 'term.uploadedImagePath' : 'term.pastedImagePath'));
      } else if (payload.compressed) {
        onFeedback?.(tGlobal(isUpload ? 'term.compressedUploadImage' : 'term.compressedPasteImage'));
      } else {
        onFeedback?.(tGlobal(isUpload ? 'term.uploadImageDone' : 'term.pasteImageDone'));
      }
    }
    return {
      ok: true,
      mode: res.mode,
      path: res.path,
      compressed: payload.compressed,
    };
  } catch (err) {
    const code = err instanceof Error ? err.message : '';
    if (code === 'IMAGE_TOO_LARGE') {
      const msg = tGlobal('term.imageTooLarge');
      onFeedback?.(msg);
      return { ok: false, error: msg };
    }
    if (code === 'UNSUPPORTED_IMAGE_FORMAT') {
      onFeedback?.(tGlobal('term.imageUnsupported'));
      return { ok: false, error: tGlobal('term.imageUnsupportedShort') };
    }
    if (code === 'IMAGE_READ_FAILED') {
      const msg = tGlobal('term.imageReadFailed');
      onFeedback?.(msg);
      return { ok: false, error: msg };
    }
    if (
      source === 'clipboard' &&
      pane.hostId === 'local' &&
      file.size <= DIRECT_CLIPBOARD_SAFE_BYTES
    ) {
      // Fallback: only attempt native Ctrl+V when clipboard image is small enough to avoid X11 INCR deadlock
      sendRawCtrlV();
      if (!options?.silentSuccess) {
        onFeedback?.(tGlobal('term.pasteImageDone'));
      }
      return { ok: true, mode: 'clipboard', compressed: false };
    }
    const errMsg = tGlobal(isUpload ? 'term.imageUploadFailed' : 'term.imagePasteFailed');
    onFeedback?.(errMsg);
    return { ok: false, error: errMsg };
  }
}

/**
 * Sequentially uploads one or more picked images from a mobile/desktop file picker
 * into a tmux pane, spacing multi-file local X11 clipboard handoffs safely so `agy`/`claude`
 * finishes attaching each image before the next one replaces the clipboard owner.
 */
export async function uploadImagesToPane(
  pane: { key: string; hostId: string },
  files: ReadonlyArray<Blob>,
  onFeedback?: (label: string) => void,
  options?: {
    onAfterEach?: () => void;
  },
): Promise<{ uploaded: number; failed: number }> {
  const imageFiles = files.filter((f) => f && f.size > 0 && isLikelyImageFile(f));
  if (imageFiles.length === 0) {
    onFeedback?.(tGlobal('term.selectValidImage'));
    return { uploaded: 0, failed: 0 };
  }

  if (imageFiles.length === 1) {
    const res = await pasteImageToPane(pane, imageFiles[0], () => {}, onFeedback, {
      source: 'upload',
    });
    if (res.ok) {
      options?.onAfterEach?.();
      return { uploaded: 1, failed: 0 };
    }
    return { uploaded: 0, failed: 1 };
  }

  let uploaded = 0;
  let failed = 0;
  const interFileDelayMs = pane.hostId === 'local' ? 450 : 120;

  for (let i = 0; i < imageFiles.length; i += 1) {
    const res = await pasteImageToPane(pane, imageFiles[i], () => {}, onFeedback, {
      source: 'upload',
      progressSuffix: ` (${i + 1}/${imageFiles.length})`,
      silentSuccess: true,
    });
    if (res.ok) {
      uploaded += 1;
      options?.onAfterEach?.();
    } else {
      failed += 1;
    }
    if (i < imageFiles.length - 1) {
      await new Promise((resolve) => window.setTimeout(resolve, interFileDelayMs));
    }
  }

  if (uploaded > 0 && failed === 0) {
    onFeedback?.(tGlobal('term.uploadedNImages', { count: uploaded }));
  } else if (uploaded > 0 && failed > 0) {
    onFeedback?.(
      tGlobal('term.uploadedPartialImages', {
        uploaded,
        total: imageFiles.length,
        failed,
      }),
    );
  } else {
    onFeedback?.(tGlobal('term.imageUploadFailed'));
  }
  return { uploaded, failed };
}

/**
 * Copies text to the system clipboard, using `navigator.clipboard.writeText` when available
 * and falling back to a temporary off-screen `<textarea>` + `document.execCommand('copy')`
 * (essential for non-HTTPS LAN / ZeroTier HTTP origins). Preserves current focus cleanly.
 */
export async function writeClipboardText(text: string): Promise<boolean> {
  if (!text) return false;

  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback (e.g. non-secure HTTP context or permission denied)
    }
  }

  if (typeof document === 'undefined') return false;
  const prevActive = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.position = 'fixed';
  ta.style.top = '0';
  ta.style.left = '0';
  ta.style.width = '1px';
  ta.style.height = '1px';
  ta.style.padding = '0';
  ta.style.border = '0';
  ta.style.pointerEvents = 'none';
  ta.style.opacity = '0';
  document.body.appendChild(ta);

  let ok = false;
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    document.body.removeChild(ta);
    if (prevActive && typeof prevActive.focus === 'function') {
      try {
        prevActive.focus({ preventScroll: true });
      } catch {
        // ignore focus restore error
      }
    }
  }
  return ok;
}

/** Alias for `writeClipboardText` for mobile selection & UI callers. */
export const copyTextToClipboard = writeClipboardText;

export interface TerminalSelectableLine {
  index: number;
  text: string;
  /** Pure horizontal TUI rule / box border (rendered as a compact 1px hairline instead of wrapping 200+ chars) */
  isDivider?: boolean;
  /** Blank padding row */
  isEmpty?: boolean;
}

export interface TerminalSelectableSnapshot {
  lines: TerminalSelectableLine[];
  /** 0-based index in `lines` matching the top of the current xterm viewport */
  viewportStartIndex: number;
  /** 0-based index in `lines` matching the bottom of the current xterm viewport */
  viewportEndIndex: number;
  /** 0-based index in `lines` closest to the long-press point or cursor */
  initialTargetIndex: number;
  /** Optional 0-based character offset in `lines[initialTargetIndex].text` */
  initialTargetCol?: number;
  /** True when the user was scrolled to the bottom of the terminal before opening selection mode */
  preferBottom?: boolean;
  /** Joined visible viewport text (for one-tap "复制全屏") */
  screenText: string;
}

const PURE_DIVIDER_CHAR_RE = /^[\s┌┐└┘├┤┬┴┼╭╮╯╰╔╗╚╝╠╣╦╩╬╞╡╪╧╤╟╢╫═━─┄┅┈┉\-–—_=~·•]+$/;
const DIVIDER_RULE_CHAR_RE = /[─━═┄┅┈┉\-–—_=~·•]/g;
const LONG_UNICODE_RULE_RUN_RE = /([─━═┄┅┈┉])\1{11,}/g;

/**
 * Returns true for pure decorative horizontal TUI dividers (e.g. 213-char `────...────`
 * or `╭────...────╮`) that carry no user text and would otherwise wrap into 6–8 stacked
 * lines on a narrow mobile screen.
 */
export function isTerminalDividerLine(text: string): boolean {
  const trimmed = (text || '').trim();
  if (trimmed.length < 6) return false;
  if (!PURE_DIVIDER_CHAR_RE.test(trimmed)) return false;
  const matches = trimmed.match(DIVIDER_RULE_CHAR_RE);
  return Boolean(matches && matches.length >= 6);
}

/**
 * Compacts overly long Unicode box-drawing rule runs inside mixed TUI lines
 * (e.g. `── Swarm ────────...──`) so they don't explode across multiple mobile rows,
 * while never touching ASCII `-`, `=`, `_` used in code/flags/markdown.
 */
export function compactInlineBoxRules(text: string): string {
  if (!text) return '';
  return text.replace(LONG_UNICODE_RULE_RUN_RE, (_, ch: string) => ch.repeat(4));
}

/**
 * Extracts the current xterm viewport + recent scrollback lines from `term.buffer.active`,
 * rejoining soft-wrapped rows (`isWrapped`) so URLs, file paths, and commands copy cleanly
 * without spurious mid-word newlines. Collapses wide TUI horizontal rules into single
 * hairline markers and deduplicates consecutive blank padding rows.
 */
export function extractTerminalSelectableSnapshot(
  term: Terminal,
  options?: {
    maxScrollbackLines?: number;
    targetViewportRow?: number;
    targetCol?: number;
    visibleTopRow?: number;
    preferBottom?: boolean;
  },
): TerminalSelectableSnapshot {
  const buf = term.buffer.active;
  const totalBufLines = buf.length;
  if (totalBufLines <= 0) {
    return {
      lines: [{ index: 0, text: '', isEmpty: true }],
      viewportStartIndex: 0,
      viewportEndIndex: 0,
      initialTargetIndex: 0,
      preferBottom: options?.preferBottom ?? true,
      screenText: '',
    };
  }

  const maxScrollback = options?.maxScrollbackLines ?? 240;
  const startBufY = Math.max(0, buf.viewportY - maxScrollback);
  const endBufY = totalBufLines - 1;

  const logicalTexts: string[] = [];
  const rowToLogical = new Map<number, { lineIndex: number; colOffset: number }>();

  for (let y = startBufY; y <= endBufY; y += 1) {
    const line = buf.getLine(y);
    const nextLine = y + 1 <= endBufY ? buf.getLine(y + 1) : undefined;
    const isContinued = Boolean(nextLine?.isWrapped);
    const rawSegment = line ? line.translateToString(!isContinued) : '';

    if (line?.isWrapped && logicalTexts.length > 0) {
      const prevIdx = logicalTexts.length - 1;
      const colOffset = logicalTexts[prevIdx].length;
      logicalTexts[prevIdx] += rawSegment;
      rowToLogical.set(y, { lineIndex: prevIdx, colOffset });
    } else {
      const nextIdx = logicalTexts.length;
      logicalTexts.push(rawSegment);
      rowToLogical.set(y, { lineIndex: nextIdx, colOffset: 0 });
    }
  }

  const clampBufY = (y: number) => Math.max(startBufY, Math.min(endBufY, y));
  const vpStartBufY =
    typeof options?.visibleTopRow === 'number'
      ? clampBufY(buf.viewportY + Math.max(0, options.visibleTopRow))
      : clampBufY(buf.viewportY);
  const vpStartMap = rowToLogical.get(vpStartBufY) ?? { lineIndex: 0, colOffset: 0 };
  const vpEndMap =
    rowToLogical.get(clampBufY(buf.viewportY + Math.max(0, term.rows - 1))) ?? {
      lineIndex: Math.max(0, logicalTexts.length - 1),
      colOffset: 0,
    };

  let rawTargetIndex = vpStartMap.lineIndex;
  let initialTargetCol: number | undefined;

  if (typeof options?.targetViewportRow === 'number') {
    const targetBufY = clampBufY(buf.viewportY + options.targetViewportRow);
    const mapped = rowToLogical.get(targetBufY);
    if (mapped) {
      rawTargetIndex = mapped.lineIndex;
      if (typeof options.targetCol === 'number') {
        initialTargetCol = Math.max(0, mapped.colOffset + options.targetCol);
      }
    }
  } else {
    const cursorBufY = clampBufY(buf.baseY + buf.cursorY);
    const mapped = rowToLogical.get(cursorBufY);
    if (mapped) {
      rawTargetIndex = mapped.lineIndex;
    }
  }

  let lastNonEmpty = -1;
  for (let i = logicalTexts.length - 1; i >= 0; i -= 1) {
    if (logicalTexts[i].trim().length > 0 && !isTerminalDividerLine(logicalTexts[i])) {
      lastNonEmpty = i;
      break;
    }
  }

  const keepCount = Math.max(
    1,
    Math.min(
      logicalTexts.length,
      Math.max(lastNonEmpty, rawTargetIndex, vpStartMap.lineIndex) + 1,
    ),
  );

  // Build compacted selectable lines:
  // - Pure horizontal TUI rules become single non-wrapping hairline dividers
  // - Consecutive blank rows collapse to at most 1 blank row
  // - Consecutive dividers collapse to at most 1 divider
  const lines: TerminalSelectableLine[] = [];
  const rawToFinal = new Map<number, number>();
  let prevWasEmpty = false;
  let prevWasDivider = false;

  for (let i = 0; i < keepCount; i += 1) {
    const raw = logicalTexts[i].trimEnd();
    const isEmpty = raw.trim().length === 0;
    const isDivider = !isEmpty && isTerminalDividerLine(raw);

    if (isEmpty && prevWasEmpty && i !== rawTargetIndex) {
      rawToFinal.set(i, Math.max(0, lines.length - 1));
      continue;
    }
    if (isDivider && prevWasDivider && i !== rawTargetIndex) {
      rawToFinal.set(i, Math.max(0, lines.length - 1));
      continue;
    }

    const finalIdx = lines.length;
    rawToFinal.set(i, finalIdx);
    lines.push({
      index: finalIdx,
      text: isDivider ? '' : compactInlineBoxRules(raw),
      ...(isDivider ? { isDivider: true } : {}),
      ...(isEmpty ? { isEmpty: true } : {}),
    });
    prevWasEmpty = isEmpty;
    prevWasDivider = isDivider;
  }

  if (lines.length === 0) {
    lines.push({ index: 0, text: '', isEmpty: true });
  }

  const mapRawIdx = (rawIdx: number) => {
    const clamped = Math.max(0, Math.min(keepCount - 1, rawIdx));
    return Math.max(0, Math.min(lines.length - 1, rawToFinal.get(clamped) ?? lines.length - 1));
  };

  const clampedVpStart = mapRawIdx(vpStartMap.lineIndex);
  const clampedVpEnd = Math.max(clampedVpStart, mapRawIdx(vpEndMap.lineIndex));
  let clampedTarget = mapRawIdx(rawTargetIndex);

  // If user clicked the keybar "选字" toggle (not long-press on a specific word) and cursor
  // landed on a blank/divider line, nudge active highlight to nearest readable content line.
  if (
    typeof options?.targetViewportRow !== 'number' &&
    (lines[clampedTarget]?.isEmpty || lines[clampedTarget]?.isDivider)
  ) {
    for (let d = 1; d < lines.length; d += 1) {
      if (
        clampedTarget - d >= 0 &&
        !lines[clampedTarget - d].isEmpty &&
        !lines[clampedTarget - d].isDivider
      ) {
        clampedTarget -= d;
        break;
      }
      if (
        clampedTarget + d < lines.length &&
        !lines[clampedTarget + d].isEmpty &&
        !lines[clampedTarget + d].isDivider
      ) {
        clampedTarget += d;
        break;
      }
    }
  }

  const screenSlice = lines
    .slice(clampedVpStart, clampedVpEnd + 1)
    .filter((l) => !l.isDivider)
    .map((l) => l.text);
  while (screenSlice.length > 0 && screenSlice[screenSlice.length - 1].trim().length === 0) {
    screenSlice.pop();
  }

  const preferBottom =
    typeof options?.preferBottom === 'boolean'
      ? options.preferBottom
      : typeof options?.targetViewportRow !== 'number' && buf.viewportY >= buf.baseY;

  return {
    lines,
    viewportStartIndex: clampedVpStart,
    viewportEndIndex: clampedVpEnd,
    initialTargetIndex: clampedTarget,
    initialTargetCol,
    preferBottom,
    screenText: screenSlice.join('\n'),
  };
}

const ASCII_TOKEN_CHAR_RE = /[A-Za-z0-9_./:@~%+=-]/;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;

/**
 * Finds a natural word/path/phrase character range around `col` in a single line
 * so long-press opens with a crisp native selection ready for OS drag handles.
 */
export function findWordRangeInLine(
  text: string,
  col: number,
): { start: number; end: number } | null {
  if (!text || text.trim().length === 0) return null;
  let pivot = Math.max(0, Math.min(text.length - 1, Math.floor(col)));

  // If finger landed on whitespace, nudge to the nearest non-whitespace char within 8 cols
  if (/\s/.test(text[pivot])) {
    let found = -1;
    for (let d = 1; d <= 8; d += 1) {
      if (pivot - d >= 0 && !/\s/.test(text[pivot - d])) {
        found = pivot - d;
        break;
      }
      if (pivot + d < text.length && !/\s/.test(text[pivot + d])) {
        found = pivot + d;
        break;
      }
    }
    if (found === -1) {
      const first = text.search(/\S/);
      if (first === -1) return null;
      let last = text.length - 1;
      while (last > first && /\s/.test(text[last])) last -= 1;
      return { start: first, end: last + 1 };
    }
    pivot = found;
  }

  const ch = text[pivot];
  let start = pivot;
  let end = pivot + 1;

  if (ASCII_TOKEN_CHAR_RE.test(ch)) {
    while (start > 0 && ASCII_TOKEN_CHAR_RE.test(text[start - 1])) start -= 1;
    while (end < text.length && ASCII_TOKEN_CHAR_RE.test(text[end])) end += 1;
  } else if (CJK_CHAR_RE.test(ch)) {
    const maxRadius = 8;
    while (start > 0 && pivot - start < maxRadius && CJK_CHAR_RE.test(text[start - 1])) {
      start -= 1;
    }
    while (end < text.length && end - pivot < maxRadius && CJK_CHAR_RE.test(text[end])) {
      end += 1;
    }
  } else {
    while (start > 0 && !/\s/.test(text[start - 1])) start -= 1;
    while (end < text.length && !/\s/.test(text[end])) end += 1;
  }

  return end > start ? { start, end } : null;
}

/**
 * Selects a character range `[startOffset, endOffset)` inside an element's first text node
 * via `document.createRange()` + `window.getSelection()` so Android/iOS native blue handles appear.
 */
export function selectTextRangeInElement(
  el: HTMLElement,
  startOffset: number,
  endOffset: number,
): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  const sel = window.getSelection();
  if (!sel) return false;

  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const textNode = walker.nextNode() as Text | null;
  if (!textNode || !textNode.data.length) return false;

  const len = textNode.data.length;
  const safeStart = Math.max(0, Math.min(len, startOffset));
  const safeEnd = Math.max(safeStart, Math.min(len, endOffset));
  if (safeEnd <= safeStart) return false;

  try {
    const range = document.createRange();
    range.setStart(textNode, safeStart);
    range.setEnd(textNode, safeEnd);
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  } catch {
    return false;
  }
}

export function selectWholeElementText(el: HTMLElement): boolean {
  if (typeof window === 'undefined' || typeof document === 'undefined') return false;
  const sel = window.getSelection();
  if (!sel) return false;
  const text = el.textContent ?? '';
  if (!text.trim()) return false;
  const first = text.search(/\S/);
  let last = text.length - 1;
  while (last > first && /\s/.test(text[last])) last -= 1;
  return selectTextRangeInElement(el, Math.max(0, first), last + 1);
}

export function clientPointToTerminalCell(
  hostEl: HTMLElement,
  term: Terminal,
  clientX: number,
  clientY: number,
): { viewportRow: number; col: number } | null {
  const screenEl = hostEl.querySelector('.xterm-screen') ?? hostEl;
  const rect = screenEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  const cols = Math.max(1, term.cols || 80);
  const rows = Math.max(1, term.rows || 24);
  const cellW = rect.width / cols;
  const cellH = rect.height / rows;
  const col = Math.max(0, Math.min(cols - 1, Math.floor((clientX - rect.left) / Math.max(1, cellW))));
  const viewportRow = Math.max(
    0,
    Math.min(rows - 1, Math.floor((clientY - rect.top) / Math.max(1, cellH))),
  );
  return { viewportRow, col };
}

export interface TerminalLongPressTrigger {
  clientX: number;
  clientY: number;
  viewportRow: number;
  col: number;
}

export interface TerminalLongPressController {
  wasRecentlyTriggered: (withinMs?: number) => boolean;
  dispose: () => void;
}

const DEFAULT_LONG_PRESS_DELAY_MS = 380;
const DEFAULT_LONG_PRESS_MOVE_TOLERANCE_PX = 8;

/**
 * Detects a stationary single-finger long-press (~380ms, movement < 8px) on a terminal host
 * without interfering with normal single-finger scrolling, 2-finger pinch zoom, or quick taps.
 */
export function attachTerminalLongPress(
  hostEl: HTMLElement,
  term: Terminal,
  options: {
    isEnabled?: () => boolean;
    delayMs?: number;
    moveTolerancePx?: number;
    onTrigger: (info: TerminalLongPressTrigger) => void;
  },
): TerminalLongPressController {
  const delayMs = options.delayMs ?? DEFAULT_LONG_PRESS_DELAY_MS;
  const moveTolerancePx = options.moveTolerancePx ?? DEFAULT_LONG_PRESS_MOVE_TOLERANCE_PX;

  let timer: number | null = null;
  let startX = 0;
  let startY = 0;
  let triggeredForTouch = false;
  let lastTriggeredAt = -Infinity;

  const clearTimer = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const onTouchStart = (ev: TouchEvent) => {
    clearTimer();
    triggeredForTouch = false;
    if (options.isEnabled && !options.isEnabled()) return;
    if (ev.touches.length !== 1) return;

    const t = ev.touches[0];
    startX = t.clientX;
    startY = t.clientY;
    timer = window.setTimeout(() => {
      timer = null;
      if (options.isEnabled && !options.isEnabled()) return;
      triggeredForTouch = true;
      lastTriggeredAt = performance.now();
      try {
        navigator.vibrate?.(15);
      } catch {
        // ignore unsupported vibration API
      }
      try {
        term.textarea?.blur();
      } catch {
        // ignore
      }
      const cell = clientPointToTerminalCell(hostEl, term, startX, startY);
      options.onTrigger({
        clientX: startX,
        clientY: startY,
        viewportRow: cell?.viewportRow ?? 0,
        col: cell?.col ?? 0,
      });
    }, delayMs);
  };

  const onTouchMove = (ev: TouchEvent) => {
    if (ev.touches.length !== 1) {
      clearTimer();
      return;
    }
    if (triggeredForTouch) {
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      return;
    }
    if (timer === null) return;
    const t = ev.touches[0];
    if (Math.hypot(t.clientX - startX, t.clientY - startY) >= moveTolerancePx) {
      clearTimer();
    }
  };

  const onTouchEnd = (ev: TouchEvent) => {
    clearTimer();
    if (triggeredForTouch) {
      if (ev.cancelable) ev.preventDefault();
      ev.stopPropagation();
      if (ev.touches.length === 0) {
        triggeredForTouch = false;
      }
    }
  };

  const onContextMenu = (ev: MouseEvent) => {
    if (performance.now() - lastTriggeredAt < 900) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  };

  hostEl.addEventListener('touchstart', onTouchStart, { passive: true, capture: true });
  hostEl.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
  hostEl.addEventListener('touchend', onTouchEnd, { passive: false, capture: true });
  hostEl.addEventListener('touchcancel', onTouchEnd, { passive: true, capture: true });
  hostEl.addEventListener('contextmenu', onContextMenu, { capture: true });

  return {
    wasRecentlyTriggered: (withinMs = 650) => performance.now() - lastTriggeredAt < withinMs,
    dispose: () => {
      clearTimer();
      triggeredForTouch = false;
      hostEl.removeEventListener('touchstart', onTouchStart, true);
      hostEl.removeEventListener('touchmove', onTouchMove, true);
      hostEl.removeEventListener('touchend', onTouchEnd, true);
      hostEl.removeEventListener('touchcancel', onTouchEnd, true);
      hostEl.removeEventListener('contextmenu', onContextMenu, true);
    },
  };
}

export interface TerminalCellCoord {
  /** 0-based row in `term.buffer.active` */
  row: number;
  /** 0-based column in `0 .. term.cols - 1` */
  col: number;
}

export interface XtermSelectionEndpoints {
  start: TerminalCellCoord;
  end: TerminalCellCoord;
}

export interface ComputedXtermSelectionRange {
  startCol: number;
  startRow: number;
  length: number;
  start: TerminalCellCoord;
  end: TerminalCellCoord;
}

export interface SelectionHandlePoint {
  x: number;
  y: number;
  visible: boolean;
}

export interface SelectionHandlePixels {
  start: SelectionHandlePoint;
  end: SelectionHandlePoint;
}

export function compareTerminalCells(a: TerminalCellCoord, b: TerminalCellCoord): number {
  if (a.row !== b.row) return a.row - b.row;
  return a.col - b.col;
}

/**
 * Computes normalized xterm `term.select(startCol, startRow, length)` arguments
 * from two arbitrary (possibly reversed) buffer cell endpoints (inclusive).
 */
export function computeXtermSelectionRange(
  anchor: TerminalCellCoord,
  focus: TerminalCellCoord,
  cols: number,
): ComputedXtermSelectionRange {
  const safeCols = Math.max(1, Math.floor(cols));
  const clampCell = (c: TerminalCellCoord): TerminalCellCoord => ({
    row: Math.max(0, Math.floor(c.row)),
    col: Math.max(0, Math.min(safeCols - 1, Math.floor(c.col))),
  });
  const a = clampCell(anchor);
  const b = clampCell(focus);
  const [start, end] = compareTerminalCells(a, b) <= 0 ? [a, b] : [b, a];
  const length = Math.max(1, (end.row - start.row) * safeCols + (end.col - start.col) + 1);
  return {
    startCol: start.col,
    startRow: start.row,
    length,
    start,
    end,
  };
}

function getBufferCellChar(
  bufLine: ReturnType<Terminal['buffer']['active']['getLine']>,
  col: number,
): { ch: string; width: number } {
  if (!bufLine) return { ch: '', width: 1 };
  const cell = bufLine.getCell(col);
  if (!cell) return { ch: '', width: 1 };
  return {
    ch: cell.getChars() || '',
    width: cell.getWidth(),
  };
}

function snapColToCharStart(
  bufLine: ReturnType<Terminal['buffer']['active']['getLine']>,
  col: number,
  cols: number,
): number {
  const clamped = Math.max(0, Math.min(cols - 1, Math.floor(col)));
  if (!bufLine) return clamped;
  const { width } = getBufferCellChar(bufLine, clamped);
  if (width === 0 && clamped > 0) return clamped - 1;
  return clamped;
}

function snapColToCharEnd(
  bufLine: ReturnType<Terminal['buffer']['active']['getLine']>,
  col: number,
  cols: number,
): number {
  const clamped = Math.max(0, Math.min(cols - 1, Math.floor(col)));
  if (!bufLine) return clamped;
  const { width } = getBufferCellChar(bufLine, clamped);
  if (width === 2 && clamped + 1 < cols) return clamped + 1;
  return clamped;
}

/**
 * Selects an exact inclusive range `[anchor, focus]` directly on the live xterm buffer
 * (automatically snapping wide CJK cell boundaries so characters are never split in half).
 */
export function selectXtermCellRange(
  term: Terminal,
  anchor: TerminalCellCoord,
  focus: TerminalCellCoord,
): XtermSelectionEndpoints | null {
  const cols = Math.max(1, term.cols || 80);
  const buf = term.buffer.active;
  const maxRow = Math.max(0, buf.length - 1);
  const clampRow = (r: number) => Math.max(0, Math.min(maxRow, Math.floor(r)));

  const raw = computeXtermSelectionRange(
    { row: clampRow(anchor.row), col: anchor.col },
    { row: clampRow(focus.row), col: focus.col },
    cols,
  );
  const startLine = buf.getLine(raw.start.row);
  const endLine = buf.getLine(raw.end.row);
  const snappedStart: TerminalCellCoord = {
    row: raw.start.row,
    col: snapColToCharStart(startLine, raw.start.col, cols),
  };
  const snappedEnd: TerminalCellCoord = {
    row: raw.end.row,
    col: snapColToCharEnd(endLine, raw.end.col, cols),
  };
  const finalRange = computeXtermSelectionRange(snappedStart, snappedEnd, cols);
  term.select(finalRange.startCol, finalRange.startRow, finalRange.length);
  return { start: finalRange.start, end: finalRange.end };
}

function classifyCellChar(ch: string): 'space' | 'ascii' | 'cjk' | 'other' {
  if (!ch || /^\s+$/.test(ch)) return 'space';
  if (ASCII_TOKEN_CHAR_RE.test(ch)) return 'ascii';
  if (CJK_CHAR_RE.test(ch)) return 'cjk';
  return 'other';
}

/**
 * Selects a natural word/path/CJK span directly on the xterm buffer around `(row, col)`
 * using buffer cell widths directly (100% accurate for 2-column CJK characters).
 */
export function selectWordAtBufferCell(
  term: Terminal,
  row: number,
  col: number,
): XtermSelectionEndpoints | null {
  const cols = Math.max(1, term.cols || 80);
  const buf = term.buffer.active;
  if (buf.length <= 0) return null;
  const safeRow = Math.max(0, Math.min(buf.length - 1, Math.floor(row)));
  const bufLine = buf.getLine(safeRow);
  if (!bufLine) return null;

  let pivot = snapColToCharStart(bufLine, col, cols);
  let pivotInfo = getBufferCellChar(bufLine, pivot);
  let kind = classifyCellChar(pivotInfo.ch);

  // Nudge to nearest non-whitespace cell within 8 columns if finger landed on empty space
  if (kind === 'space') {
    let found = -1;
    for (let d = 1; d <= 8; d += 1) {
      if (pivot - d >= 0) {
        const c = snapColToCharStart(bufLine, pivot - d, cols);
        if (classifyCellChar(getBufferCellChar(bufLine, c).ch) !== 'space') {
          found = c;
          break;
        }
      }
      if (pivot + d < cols) {
        const c = snapColToCharStart(bufLine, pivot + d, cols);
        if (classifyCellChar(getBufferCellChar(bufLine, c).ch) !== 'space') {
          found = c;
          break;
        }
      }
    }
    if (found === -1) {
      return selectLogicalLineAtBufferRow(term, safeRow);
    }
    pivot = found;
    pivotInfo = getBufferCellChar(bufLine, pivot);
    kind = classifyCellChar(pivotInfo.ch);
  }

  let startCol = pivot;
  let endCol = snapColToCharEnd(bufLine, pivot, cols);

  const maxSpanCols = kind === 'cjk' ? 12 : cols;

  // Expand left
  let cur = startCol - 1;
  while (cur >= 0 && pivot - cur <= maxSpanCols) {
    const cStart = snapColToCharStart(bufLine, cur, cols);
    const info = getBufferCellChar(bufLine, cStart);
    const cKind = classifyCellChar(info.ch);
    if (cKind !== kind) break;
    startCol = cStart;
    cur = cStart - 1;
  }

  // Expand right
  cur = endCol + 1;
  while (cur < cols && cur - pivot <= maxSpanCols) {
    const info = getBufferCellChar(bufLine, cur);
    if (info.width === 0) {
      cur += 1;
      continue;
    }
    const cKind = classifyCellChar(info.ch);
    if (cKind !== kind) break;
    endCol = snapColToCharEnd(bufLine, cur, cols);
    cur = endCol + 1;
  }

  return selectXtermCellRange(term, { row: safeRow, col: startCol }, { row: safeRow, col: endCol });
}

/**
 * Selects the full logical line (joining native & reflow-soft-wrapped rows, trimming trailing spaces) at `row`.
 */
export function selectLogicalLineAtBufferRow(
  term: Terminal,
  row: number,
  visualRowMap?: readonly VisualRowMapping[] | null,
): XtermSelectionEndpoints | null {
  const cols = Math.max(1, term.cols || 80);
  const buf = term.buffer.active;
  if (buf.length <= 0) return null;
  let safeRow = Math.max(0, Math.min(buf.length - 1, Math.floor(row)));

  // If the target row is completely blank, nudge to nearest non-blank row
  const rowHasText = (r: number) => {
    const ln = buf.getLine(r);
    if (!ln) return false;
    const t = ln.translateToString(true);
    return t.trim().length > 0 && !isTerminalDividerLine(t);
  };
  if (!rowHasText(safeRow)) {
    for (let d = 1; d < 24; d += 1) {
      if (safeRow - d >= 0 && rowHasText(safeRow - d)) {
        safeRow -= d;
        break;
      }
      if (safeRow + d < buf.length && rowHasText(safeRow + d)) {
        safeRow += d;
        break;
      }
    }
  }

  const isRowContinuation = (r: number): boolean => {
    if (r <= 0 || r >= buf.length) return false;
    if (buf.getLine(r)?.isWrapped) return true;
    return Boolean(resolveVisualRowMappingAtBufferRow(buf, r, visualRowMap)?.softWrapped);
  };

  let firstRow = safeRow;
  while (firstRow > 0 && isRowContinuation(firstRow)) {
    firstRow -= 1;
  }
  let lastRow = safeRow;
  while (lastRow + 1 < buf.length && isRowContinuation(lastRow + 1)) {
    lastRow += 1;
  }

  // Find first non-space col on firstRow and last non-space col on lastRow
  const firstLine = buf.getLine(firstRow);
  const lastLine = buf.getLine(lastRow);
  let startCol = 0;
  if (firstLine) {
    for (let c = 0; c < cols; c += 1) {
      const info = getBufferCellChar(firstLine, c);
      if (info.width > 0 && info.ch && !/^\s+$/.test(info.ch)) {
        startCol = c;
        break;
      }
    }
  }
  let endCol = cols - 1;
  if (lastLine) {
    let foundLast = -1;
    for (let c = cols - 1; c >= 0; c -= 1) {
      const info = getBufferCellChar(lastLine, c);
      if (info.width === 0) continue;
      if (info.ch && !/^\s+$/.test(info.ch)) {
        foundLast = snapColToCharEnd(lastLine, c, cols);
        break;
      }
    }
    endCol = foundLast >= 0 ? foundLast : cols - 1;
  }

  if (firstRow === lastRow && endCol < startCol) {
    return null;
  }
  return selectXtermCellRange(term, { row: firstRow, col: startCol }, { row: lastRow, col: endCol });
}

export function clientPointToBufferCell(
  hostEl: HTMLElement,
  term: Terminal,
  clientX: number,
  clientY: number,
): TerminalCellCoord | null {
  const screenEl = hostEl.querySelector('.xterm-screen') ?? hostEl;
  const rect = screenEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  const cols = Math.max(1, term.cols || 80);
  const rows = Math.max(1, term.rows || 24);
  const cellW = rect.width / cols;
  const cellH = rect.height / rows;
  const col = Math.max(0, Math.min(cols - 1, Math.floor((clientX - rect.left) / Math.max(0.5, cellW))));
  const viewportRow = Math.max(
    0,
    Math.min(rows - 1, Math.floor((clientY - rect.top) / Math.max(0.5, cellH))),
  );
  const buf = term.buffer.active;
  const row = Math.max(0, Math.min(Math.max(0, buf.length - 1), buf.viewportY + viewportRow));
  return { row, col };
}

/**
 * Computes pixel positions of the start and end selection handles relative to `wrapperEl`,
 * directly on top of the live xterm canvas (handles both native 2D scroll & horizontal pan).
 */
export function computeSelectionHandlePixels(
  hostEl: HTMLElement,
  wrapperEl: HTMLElement,
  term: Terminal,
  endpoints: XtermSelectionEndpoints,
): SelectionHandlePixels | null {
  const screenEl = hostEl.querySelector('.xterm-screen') ?? hostEl;
  const screenRect = screenEl.getBoundingClientRect();
  const wrapRect = wrapperEl.getBoundingClientRect();
  if (screenRect.width <= 0 || screenRect.height <= 0 || wrapRect.width <= 0 || wrapRect.height <= 0) {
    return null;
  }
  const cols = Math.max(1, term.cols || 80);
  const rows = Math.max(1, term.rows || 24);
  const cellW = screenRect.width / cols;
  const cellH = screenRect.height / rows;
  const vpY = term.buffer.active.viewportY;

  const startVpRow = endpoints.start.row - vpY;
  const endVpRow = endpoints.end.row - vpY;

  const startX = screenRect.left - wrapRect.left + endpoints.start.col * cellW;
  const rawStartY = screenRect.top - wrapRect.top + (startVpRow + 1) * cellH;
  const endX = screenRect.left - wrapRect.left + (endpoints.end.col + 1) * cellW;
  const rawEndY = screenRect.top - wrapRect.top + (endVpRow + 1) * cellH;

  const isVisible = (x: number, y: number, vpRow: number) =>
    vpRow >= 0 &&
    vpRow < rows &&
    x >= -12 &&
    x <= wrapRect.width + 12 &&
    y >= 0 &&
    y <= wrapRect.height + 24;

  // Keep bottom-row teardrop handles visibly inside the wrapper instead of clipped by overflow-hidden
  const clampVisibleY = (y: number) =>
    y > wrapRect.height - 20 && y <= wrapRect.height + 24 ? Math.max(4, wrapRect.height - 20) : y;

  return {
    start: {
      x: startX,
      y: clampVisibleY(rawStartY),
      visible: isVisible(startX, rawStartY, startVpRow),
    },
    end: {
      x: endX,
      y: clampVisibleY(rawEndY),
      visible: isVisible(endX, rawEndY, endVpRow),
    },
  };
}

export interface SelectionHandleDragState {
  fixedEndpoint: TerminalCellCoord;
  offsetX: number;
  offsetY: number;
}

/**
 * Captures the opposite fixed endpoint and finger-to-cell offset when dragging a teardrop handle
 * so touching a handle below the text never causes a 1-row downward jump.
 */
export function beginSelectionHandleDrag(
  hostEl: HTMLElement,
  term: Terminal,
  endpoints: XtermSelectionEndpoints,
  which: 'start' | 'end',
  clientX: number,
  clientY: number,
): SelectionHandleDragState {
  const fixedEndpoint = which === 'start' ? endpoints.end : endpoints.start;
  const movingEndpoint = which === 'start' ? endpoints.start : endpoints.end;
  const screenEl = hostEl.querySelector('.xterm-screen') ?? hostEl;
  const rect = screenEl.getBoundingClientRect();
  let offsetX = 0;
  let offsetY = -14;
  if (rect.width > 0 && rect.height > 0) {
    const cols = Math.max(1, term.cols || 80);
    const rows = Math.max(1, term.rows || 24);
    const cellW = rect.width / cols;
    const cellH = rect.height / rows;
    const vpRow = movingEndpoint.row - term.buffer.active.viewportY;
    const targetCenterX = rect.left + (movingEndpoint.col + 0.5) * cellW;
    const targetCenterY = rect.top + (vpRow + 0.5) * cellH;
    offsetX = Math.max(-24, Math.min(24, targetCenterX - clientX));
    offsetY = Math.max(-36, Math.min(12, targetCenterY - clientY));
  }
  return { fixedEndpoint, offsetX, offsetY };
}

export interface TerminalTouchSelectionController {
  wasRecentlyTriggered: (withinMs?: number) => boolean;
  isDraggingSelection: () => boolean;
  dispose: () => void;
}

/**
 * Direct in-place xterm touch text selection controller (no fullscreen popup/reflow!):
 * - Outside select mode: touch holding/tapping NEVER enters select mode or selects text
 *   (unless `allowLongPress: true` is explicitly passed), preventing accidental selection
 *   when scrolling or resting a finger on mobile.
 * - Inside select mode (explicitly toggled via keybar "选字"): single-finger tap/drag selects
 *   characters directly on the live xterm buffer while preserving 2-finger pinch-zoom.
 */
export function attachTerminalTouchSelection(
  hostEl: HTMLElement,
  term: Terminal,
  options: {
    isSelectMode: () => boolean;
    /** Opt-in stationary long-press activation outside select mode. Defaults to `false` (toggle-only). */
    allowLongPress?: boolean;
    delayMs?: number;
    moveTolerancePx?: number;
    onSelectionChange: (endpoints: XtermSelectionEndpoints, enterMode: boolean) => void;
    onGestureActive?: () => void;
  },
): TerminalTouchSelectionController {
  const allowLongPress = options.allowLongPress === true;
  const delayMs = options.delayMs ?? 360;
  const moveTolerancePx = options.moveTolerancePx ?? DEFAULT_LONG_PRESS_MOVE_TOLERANCE_PX;

  let timer: number | null = null;
  let startX = 0;
  let startY = 0;
  let dragActive = false;
  let dragAnchor: TerminalCellCoord | null = null;
  let dragMoved = false;
  let lastTriggeredAt = -Infinity;
  let lastTouchAt = -Infinity;

  const clearTimer = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const onTouchStart = (ev: TouchEvent) => {
    clearTimer();
    dragActive = false;
    dragAnchor = null;
    dragMoved = false;
    lastTouchAt = performance.now();

    if (ev.touches.length !== 1) return;
    const t = ev.touches[0];
    startX = t.clientX;
    startY = t.clientY;

    // Already in in-place select mode: single-finger touch directly starts selecting on xterm
    if (options.isSelectMode()) {
      const cell = clientPointToBufferCell(hostEl, term, startX, startY);
      if (!cell) return;
      if (ev.cancelable) ev.preventDefault();
      ev.stopImmediatePropagation();
      dragActive = true;
      dragAnchor = cell;
      dragMoved = false;
      lastTriggeredAt = performance.now();
      options.onGestureActive?.();
      try {
        term.textarea?.blur();
      } catch {
        // ignore
      }
      const endpoints = selectWordAtBufferCell(term, cell.row, cell.col);
      if (endpoints) {
        options.onSelectionChange(endpoints, true);
      }
      return;
    }

    // Normal mode: never trigger text selection on hold unless explicitly opted in
    if (!allowLongPress) {
      return;
    }

    // Optional long-press activation (disabled by default)
    timer = window.setTimeout(() => {
      timer = null;
      const cell = clientPointToBufferCell(hostEl, term, startX, startY);
      if (!cell) return;
      dragActive = true;
      dragAnchor = cell;
      dragMoved = false;
      lastTriggeredAt = performance.now();
      options.onGestureActive?.();
      try {
        navigator.vibrate?.(15);
      } catch {
        // ignore unsupported vibration API
      }
      try {
        term.textarea?.blur();
      } catch {
        // ignore
      }
      const endpoints = selectWordAtBufferCell(term, cell.row, cell.col);
      if (endpoints) {
        dragAnchor = endpoints.start;
        options.onSelectionChange(endpoints, true);
      }
    }, delayMs);
  };

  const onTouchMove = (ev: TouchEvent) => {
    lastTouchAt = performance.now();
    if (ev.touches.length !== 1) {
      clearTimer();
      dragActive = false;
      dragAnchor = null;
      return;
    }
    const t = ev.touches[0];
    if (dragActive && dragAnchor) {
      if (ev.cancelable) ev.preventDefault();
      ev.stopImmediatePropagation();
      if (!dragMoved && Math.hypot(t.clientX - startX, t.clientY - startY) < 4) {
        return;
      }
      dragMoved = true;
      lastTriggeredAt = performance.now();
      const focusCell = clientPointToBufferCell(hostEl, term, t.clientX, t.clientY);
      if (!focusCell) return;
      const endpoints = selectXtermCellRange(term, dragAnchor, focusCell);
      if (endpoints) {
        options.onSelectionChange(endpoints, true);
      }
      return;
    }
    if (timer !== null && Math.hypot(t.clientX - startX, t.clientY - startY) >= moveTolerancePx) {
      clearTimer();
    }
  };

  const onTouchEnd = (ev: TouchEvent) => {
    clearTimer();
    lastTouchAt = performance.now();
    if (dragActive) {
      if (ev.cancelable) ev.preventDefault();
      ev.stopImmediatePropagation();
      lastTriggeredAt = performance.now();
      if (ev.touches.length === 0) {
        dragActive = false;
        dragAnchor = null;
        dragMoved = false;
      }
    }
  };

  const onContextMenu = (ev: MouseEvent) => {
    const now = performance.now();
    // Suppress mobile browser context menu / OS selection callout during select mode
    // or right after touch holds on the terminal canvas (desktop right-click stays untouched).
    if (options.isSelectMode() || now - lastTriggeredAt < 900 || now - lastTouchAt < 1200) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  };

  // Guard against mobile browsers synthesizing double-tap mouse events that cause xterm.js
  // to highlight a word when select mode is OFF (desktop mouse never sets `lastTouchAt`).
  const selectionGuardDisposable = term.onSelectionChange(() => {
    if (!options.isSelectMode() && performance.now() - lastTouchAt < 900 && term.hasSelection()) {
      term.clearSelection();
    }
  });

  hostEl.addEventListener('touchstart', onTouchStart, { passive: false, capture: true });
  hostEl.addEventListener('touchmove', onTouchMove, { passive: false, capture: true });
  hostEl.addEventListener('touchend', onTouchEnd, { passive: false, capture: true });
  hostEl.addEventListener('touchcancel', onTouchEnd, { passive: true, capture: true });
  hostEl.addEventListener('contextmenu', onContextMenu, { capture: true });

  return {
    wasRecentlyTriggered: (withinMs = 650) => performance.now() - lastTriggeredAt < withinMs,
    isDraggingSelection: () => dragActive,
    dispose: () => {
      clearTimer();
      dragActive = false;
      dragAnchor = null;
      selectionGuardDisposable.dispose();
      hostEl.removeEventListener('touchstart', onTouchStart, true);
      hostEl.removeEventListener('touchmove', onTouchMove, true);
      hostEl.removeEventListener('touchend', onTouchEnd, true);
      hostEl.removeEventListener('touchcancel', onTouchEnd, true);
      hostEl.removeEventListener('contextmenu', onContextMenu, true);
    },
  };
}

export async function readClipboardText(): Promise<string | null> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
    return null;
  }
  try {
    const text = await navigator.clipboard.readText();
    return text || null;
  } catch {
    return null;
  }
}

export async function readClipboardImageBlob(): Promise<Blob | null> {
  if (typeof navigator === 'undefined' || typeof navigator.clipboard?.read !== 'function') {
    return null;
  }
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imgType = item.types.find((t) => t.startsWith('image/'));
      if (imgType) {
        return await item.getType(imgType);
      }
    }
  } catch {
    // Ignore permission denied / non-secure origin
  }
  return null;
}

export function getTerminalPromptCutAction(
  term: Terminal,
  pos: IBufferRange | undefined = term.getSelectionPosition(),
): PromptCutAction | null {
  if (!pos) return null;
  const buf = term.buffer.active;
  const cursorAbsY = buf.baseY + buf.cursorY;
  const line = buf.getLine(cursorAbsY);
  return computePromptCutAction(line, cursorAbsY, buf.cursorX, pos);
}

export interface TerminalClipboardController {
  /** Call inside `term.attachCustomKeyEventHandler(ev)`. Returns `false` if handled. */
  handleCustomKeyEvent: (ev: KeyboardEvent) => boolean;
  /** Notify whenever DOM paste fires so Ctrl+V / Ctrl+Shift+V fallback never double-pastes. */
  markDomPasteHandled: () => void;
  /** Notify when DOM paste fired with neither text nor image (lets plain Ctrl+V pass `\x16` on local). */
  handleEmptyDomPaste: () => void;
  /** True while user is holding primary mouse button dragging a selection in the terminal. */
  isPointerSelecting: () => boolean;
  dispose: () => void;
}

/**
 * Adds Kitty-style Copy-on-Select plus intuitive Cut/Copy/Paste (text + image) shortcuts to xterm.js:
 * - Drag / double-click / triple-click selection auto-copies to clipboard on mouseup (`已复制`).
 * - `Ctrl+C` (when text is selected), `Ctrl+Shift+C`, `Cmd+C` copy selected text (clears selection on plain `Ctrl+C`).
 * - `Ctrl+X` / `Ctrl+Shift+X` / `Cmd+X` (when text is selected) copy & cut if on active prompt line (`已剪切`),
 *   or safely copy-only outside the prompt line (`已复制`). Without selection, raw `\x18` passes through.
 * - `Ctrl+V` / `Ctrl+Shift+V` / `Cmd+V` paste text OR images cleanly via native DOM `paste` with Clipboard API
 *   and raw `\x16` image fallback for local CLIs (`agy` / `claude`).
 */
export function attachTerminalClipboardController(
  hostEl: HTMLElement,
  term: Terminal,
  options: {
    onSendInput: (data: string) => void;
    onPaste: (text: string) => void;
    onPasteImage?: (blob: Blob) => void;
    onRawCtrlVFallback?: () => void;
    onFeedback?: (label: string) => void;
    onPointerSelectEnd?: () => void;
    /** Notifies caller whenever user explicitly starts/clears a selection (mousedown, Ctrl+C/X/V). */
    onSelectionMutated?: () => void;
    /** Optional visual row mapping from `adaptAnsiLinesToCols` so zoomed-font soft wraps copy without spurious `\n`. */
    getVisualRowMap?: () => readonly VisualRowMapping[] | null;
    /** Optional predicate controlling whether mouseup selection refocuses `.xterm-helper-textarea` (false on mobile composer mode). */
    shouldFocusOnPointerSelect?: () => boolean;
  },
): TerminalClipboardController {
  let pointerSelecting = false;
  let lastDomPasteSeq = 0;
  let lastCopiedSelection = '';
  let lastCopiedAt = 0;
  let lastPlainCtrlVAt = -Infinity;
  let copyTimer: number | null = null;
  let pasteFallbackTimer: number | null = null;

  const markDomPasteHandled = () => {
    lastDomPasteSeq += 1;
    if (pasteFallbackTimer !== null) {
      window.clearTimeout(pasteFallbackTimer);
      pasteFallbackTimer = null;
    }
  };

  const handleEmptyDomPaste = () => {
    if (performance.now() - lastPlainCtrlVAt <= 300) {
      lastPlainCtrlVAt = -Infinity;
      options.onRawCtrlVFallback?.();
    }
  };

  const writeAndNotify = (text: string, feedbackLabel: string, dedupeCopy = false): boolean => {
    if (!text) return false;
    const now = performance.now();
    if (dedupeCopy && text === lastCopiedSelection && now - lastCopiedAt < 180) {
      return true;
    }
    lastCopiedSelection = text;
    lastCopiedAt = now;
    void writeClipboardText(text).then((ok) => {
      if (ok) {
        options.onFeedback?.(feedbackLabel);
      }
    });
    return true;
  };

  const getSelectedText = (): string => {
    return getTerminalSelectionText(term, options.getVisualRowMap?.());
  };

  const copySelection = (feedbackLabel = tGlobal('common.copied'), dedupeCopy = false): boolean => {
    if (!term.hasSelection()) return false;
    const sel = getSelectedText();
    if (!sel) return false;
    return writeAndNotify(sel, feedbackLabel, dedupeCopy);
  };

  const focusTerminalTextarea = () => {
    const ta = term.textarea;
    if (ta && document.activeElement !== ta) {
      try {
        ta.focus({ preventScroll: true });
      } catch {
        term.focus();
      }
    }
  };

  const onMouseDown = (ev: MouseEvent) => {
    if (ev.button === 0) {
      pointerSelecting = true;
      options.onSelectionMutated?.();
    }
  };

  const onWindowMouseUp = () => {
    if (!pointerSelecting) return;
    pointerSelecting = false;
    if (copyTimer !== null) {
      window.clearTimeout(copyTimer);
    }
    // Wait one tick so xterm.js finalizes drag / double-click / triple-click selection
    copyTimer = window.setTimeout(() => {
      copyTimer = null;
      if (term.hasSelection()) {
        const sel = getSelectedText();
        if (sel && sel.trim().length > 0) {
          copySelection(tGlobal('common.copied'), true);
        }
        // Keep keyboard focus on terminal on desktop so immediate Ctrl+X / Ctrl+C / Ctrl+V works
        // even if mouseup drifted outside hostEl (never steal focus into xterm textarea on mobile).
        if (options.shouldFocusOnPointerSelect ? options.shouldFocusOnPointerSelect() : true) {
          focusTerminalTextarea();
        }
      }
      options.onPointerSelectEnd?.();
    }, 15);
  };

  const onCaptureCopy = (ev: ClipboardEvent) => {
    if (!term.hasSelection() || !ev.clipboardData) return;
    const sel = getSelectedText();
    if (!sel) return;
    ev.clipboardData.setData('text/plain', sel);
    ev.preventDefault();
    ev.stopPropagation();
    lastCopiedSelection = sel;
    lastCopiedAt = performance.now();
    options.onFeedback?.(tGlobal('common.copied'));
  };

  const onCapturePaste = () => {
    markDomPasteHandled();
  };

  const scheduleClipboardReadFallback = (isPlainCtrlV: boolean) => {
    const seqAtKeyDown = lastDomPasteSeq;
    if (pasteFallbackTimer !== null) {
      window.clearTimeout(pasteFallbackTimer);
    }
    pasteFallbackTimer = window.setTimeout(() => {
      pasteFallbackTimer = null;
      if (lastDomPasteSeq !== seqAtKeyDown) {
        return; // Browser already delivered native DOM paste
      }
      void (async () => {
        const text = await readClipboardText();
        if (lastDomPasteSeq !== seqAtKeyDown) return;
        if (text) {
          options.onPaste(text);
          return;
        }
        const imgBlob = await readClipboardImageBlob();
        if (lastDomPasteSeq !== seqAtKeyDown) return;
        if (imgBlob && options.onPasteImage) {
          options.onPasteImage(imgBlob);
          return;
        }
        if (isPlainCtrlV) {
          options.onRawCtrlVFallback?.();
        }
      })();
    }, 45);
  };

  const handleCustomKeyEvent = (ev: KeyboardEvent): boolean => {
    if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return true;

    const key = (ev.key || '').toLowerCase();

    // Prevent xterm `_keyPress` from calling `preventDefault()` on Ctrl/Cmd+C/X/V
    if (ev.type === 'keypress') {
      if (key === 'v' || ((key === 'c' || key === 'x') && (ev.shiftKey || ev.metaKey || term.hasSelection()))) {
        return false;
      }
      return true;
    }

    if (ev.type !== 'keydown') return true;

    // Copy: Ctrl+Shift+C, Cmd+C, or Ctrl+C when terminal has active selection
    if (key === 'c') {
      if (term.hasSelection()) {
        ev.preventDefault();
        ev.stopPropagation();
        copySelection(tGlobal('common.copied'));
        if (!ev.shiftKey && !ev.metaKey) {
          // Clear selection after plain Ctrl+C so a second Ctrl+C sends SIGINT (\x03) cleanly
          options.onSelectionMutated?.();
          term.clearSelection();
        }
        return false;
      }
      if (ev.shiftKey || ev.metaKey) {
        return false;
      }
      return true;
    }

    // Cut: Ctrl+X, Ctrl+Shift+X, Cmd+X when terminal has active selection
    if (key === 'x') {
      if (term.hasSelection()) {
        ev.preventDefault();
        ev.stopPropagation();
        const cutAction = getTerminalPromptCutAction(term);
        options.onSelectionMutated?.();
        if (cutAction) {
          writeAndNotify(cutAction.cutText, tGlobal('term.cutDone'));
          term.clearSelection();
          options.onSendInput(cutAction.seq);
        } else {
          copySelection(tGlobal('common.copied'));
          term.clearSelection();
        }
        return false;
      }
      if (ev.shiftKey || ev.metaKey) {
        return false;
      }
      return true;
    }

    // Paste: Ctrl+V, Ctrl+Shift+V, Cmd+V (supports both text paste and image paste into agy/claude)
    if (key === 'v') {
      if (term.hasSelection()) {
        options.onSelectionMutated?.();
        term.clearSelection();
      }
      const isPlainCtrlV = ev.ctrlKey && !ev.shiftKey && !ev.metaKey;
      lastPlainCtrlVAt = isPlainCtrlV ? performance.now() : -Infinity;
      scheduleClipboardReadFallback(isPlainCtrlV);
      return false;
    }

    return true;
  };

  hostEl.addEventListener('mousedown', onMouseDown, true);
  hostEl.addEventListener('copy', onCaptureCopy, true);
  hostEl.addEventListener('paste', onCapturePaste, true);
  window.addEventListener('mouseup', onWindowMouseUp, true);

  return {
    handleCustomKeyEvent,
    markDomPasteHandled,
    handleEmptyDomPaste,
    isPointerSelecting: () => pointerSelecting || copyTimer !== null,
    dispose: () => {
      pointerSelecting = false;
      if (copyTimer !== null) {
        window.clearTimeout(copyTimer);
        copyTimer = null;
      }
      if (pasteFallbackTimer !== null) {
        window.clearTimeout(pasteFallbackTimer);
        pasteFallbackTimer = null;
      }
      hostEl.removeEventListener('mousedown', onMouseDown, true);
      hostEl.removeEventListener('copy', onCaptureCopy, true);
      hostEl.removeEventListener('paste', onCapturePaste, true);
      window.removeEventListener('mouseup', onWindowMouseUp, true);
    },
  };
}
