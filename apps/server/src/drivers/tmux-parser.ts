import type { RawTmuxPane } from './types.js';

export const TMUX_LIST_PANES_FORMAT = [
  '#{session_id}',
  '#{session_name}',
  '#{session_attached}',
  '#{window_id}',
  '#{window_index}',
  '#{window_name}',
  '#{window_active}',
  '#{pane_id}',
  '#{pane_index}',
  '#{pane_width}',
  '#{pane_height}',
  '#{pane_active}',
  '#{pane_dead}',
  '#{pane_current_command}',
  '#{pane_title}',
  '#{pane_current_path}',
  '#{pane_pid}',
  '#{window_panes}',
  '#{window_zoomed_flag}',
].join('\t');

function toInt(value: string | undefined, fallback = 0): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toBool(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

export function parseTmuxListPanes(stdout: string): RawTmuxPane[] {
  if (!stdout.trim()) return [];
  const panes: RawTmuxPane[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const cols = rawLine.split('\t');
    if (cols.length < 17) continue;

    // If pane_title contained literal tabs, re-join excess fields in the middle or slice from end
    const sessionId = cols[0];
    const sessionName = cols[1];
    const sessionAttached = toInt(cols[2]) > 0;
    const windowId = cols[3];
    const windowIndex = toInt(cols[4]);
    const windowName = cols[5];
    const windowActive = toBool(cols[6]);
    const paneId = cols[7];
    const paneIndex = toInt(cols[8]);
    const width = Math.max(1, toInt(cols[9], 80));
    const height = Math.max(1, toInt(cols[10], 24));
    const active = toBool(cols[11]);
    const dead = toBool(cols[12]);
    const currentCommand = cols[13];
    // Support both 19-col format (with window_panes, window_zoomed_flag) and legacy 17-col format in tests
    const hasWindowMeta =
      cols.length >= 19 &&
      /^\d+$/.test(cols[cols.length - 2] ?? '') &&
      /^[01]$/.test(cols[cols.length - 1] ?? '') &&
      /^\d+$/.test(cols[cols.length - 3] ?? '');
    const windowZoomed = hasWindowMeta ? toBool(cols[cols.length - 1]) : false;
    const windowPaneCount = hasWindowMeta ? Math.max(1, toInt(cols[cols.length - 2], 1)) : 1;
    const pidIdx = hasWindowMeta ? cols.length - 3 : cols.length - 1;
    const pathIdx = pidIdx - 1;
    const pid = toInt(cols[pidIdx]);
    const currentPath = cols[pathIdx];
    const paneTitle = cols.slice(14, pathIdx).join('\t');

    if (!paneId || !sessionId) continue;
    // Ignore ephemeral grouped sessions created by /ws/pty so panes are never duplicated
    if (sessionName.startsWith('_am_pty_')) continue;

    panes.push({
      sessionId,
      sessionName,
      sessionAttached,
      windowId,
      windowIndex,
      windowName,
      windowActive,
      paneId,
      paneIndex,
      width,
      height,
      windowPaneCount,
      windowZoomed,
      active,
      dead,
      currentCommand,
      paneTitle,
      currentPath,
      pid,
    });
  }

  return panes;
}

export function isTmuxNoServerError(message: string): boolean {
  return /no server running|no current client|can't find session|error connecting to .*\(No such file or directory\)|failed to connect to server/i.test(
    message
  );
}

/** POSIX single-quote shell escaping. */
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function validateTmuxPaneId(paneId: string): void {
  if (!/^%\d+$/.test(paneId)) {
    throw new Error(`Invalid tmux pane id: ${paneId}`);
  }
}

export function validateTmuxSessionName(sessionName: string): void {
  const trimmed = sessionName.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new Error('Invalid tmux session name');
  }
}

export function clampCaptureLines(lines?: number): number {
  if (typeof lines !== 'number' || !Number.isFinite(lines)) return 300;
  return Math.max(10, Math.min(2000, Math.floor(lines)));
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Splits a UTF-8 byte buffer into chunks of at most `maxChunkBytes` without ever
 * splitting a multi-byte UTF-8 character across chunk boundaries, while still
 * guaranteeing forward progress on arbitrary non-UTF-8 / invalid high-byte sequences.
 */
export function chunkUtf8Buffer(buf: Buffer, maxChunkBytes = 2048): Buffer[] {
  if (buf.length === 0) return [];
  const limit = Math.max(4, Math.floor(maxChunkBytes));
  if (buf.length <= limit) return [buf];

  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < buf.length) {
    let end = Math.min(offset + limit, buf.length);
    if (end < buf.length && (buf[end] & 0xc0) === 0x80) {
      let candidate = end - 1;
      const minCandidate = Math.max(offset, end - 3);
      while (candidate > minCandidate && (buf[candidate] & 0xc0) === 0x80) {
        candidate--;
      }
      if (candidate > offset && (buf[candidate] & 0xc0) !== 0x80) {
        end = candidate;
      }
    }
    chunks.push(buf.subarray(offset, end));
    offset = end;
  }
  return chunks;
}
