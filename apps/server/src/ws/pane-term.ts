import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type WebSocket from 'ws';
import {
  MAX_ATOMIC_PASTE_CHARS,
  computePaneTermDelta,
  createPaneTermStateFromFrame,
  shouldUseAtomicPaste,
  type ClientPaneTermMessage,
  type PaneTermState,
  type PaneTerminalFrame,
  type ServerPaneTermMessage,
} from '@agent-monitor/shared';
import type { AuthService } from '../auth.js';
import type { MonitorEngine } from '../engine/monitor.js';

function safeSend(socket: WebSocket, msg: ServerPaneTermMessage): void {
  if (socket.readyState !== 1) return;
  try {
    socket.send(JSON.stringify(msg));
  } catch {
    // Ignore transient send error
  }
}

function sha1(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex');
}

function clampInputPayload(data: string): string {
  if (data.length <= MAX_ATOMIC_PASTE_CHARS) return data;
  let end = MAX_ATOMIC_PASTE_CHARS;
  // Never slice a UTF-16 surrogate pair in half
  const lastCode = data.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return data.slice(0, end);
}

export const MAX_COALESCED_WHEEL_TICKS_PER_OP = 3;
export const MAX_FAST_SCROLL_WHEEL_TICKS_PER_OP = 100;
export const MAX_QUEUED_WHEEL_OPS = 6;
export const LOCAL_FAST_POLL_BURST_OFFSETS_MS = [35, 85, 160] as const;
export const SSH_FAST_POLL_FOLLOW_UP_MS = 90;

const MOUSE_WHEEL_SEQ_RE = /(?:\x1b\[<(?:64|65);\d+;\d+[Mm]|\x1b\[M[\x60\x61][\x20-\xff]{2})/g;

export interface PendingInputOp {
  kind: 'input' | 'paste';
  data: string;
  isWheel?: boolean;
  wheelTicks?: number;
  fastScroll?: boolean;
}

/**
 * If `data` consists exclusively of SGR or X10 mouse wheel escape sequences,
 * returns the individual tick sequences; otherwise returns `null`.
 */
export function splitMouseWheelInputTicks(data: string): string[] | null {
  if (!data) return null;
  MOUSE_WHEEL_SEQ_RE.lastIndex = 0;
  const ticks: string[] = [];
  let matchedChars = 0;
  let match: RegExpExecArray | null;
  while ((match = MOUSE_WHEEL_SEQ_RE.exec(data)) !== null) {
    if (match.index !== matchedChars) {
      return null;
    }
    ticks.push(match[0]);
    matchedChars += match[0].length;
  }
  return ticks.length > 0 && matchedChars === data.length ? ticks : null;
}

/**
 * Enqueues a Tier-1/Tier-2 input payload into the ordered FIFO queue:
 * - Atomic paste payloads act as strict FIFO barriers.
 * - Pure mouse-wheel bursts are capped at `maxWheelTicksPerOp` (default 3) ticks per op
 *   so continuous scrolling emits intermediate capture frames instead of collapsing into
 *   a single giant multi-screen jump that breaks frame overlap.
 * - Regular keystrokes still coalesce cleanly (preserving fast typing / `y\r` + `y\r`).
 */
export function enqueuePaneTermInputOp(
  pendingOps: PendingInputOp[],
  clamped: string,
  maxWheelTicksPerOp = MAX_COALESCED_WHEEL_TICKS_PER_OP,
  options?: { fastScroll?: boolean }
): void {
  if (!clamped) return;
  if (shouldUseAtomicPaste(clamped)) {
    pendingOps.push({ kind: 'paste', data: clamped });
    return;
  }

  const wheelTicks = splitMouseWheelInputTicks(clamped);
  if (wheelTicks !== null) {
    const isFastScroll = options?.fastScroll === true;
    if (isFastScroll) {
      // Fast jump-to-bottom bursts supersede any stale slow/opposite wheel ticks already queued
      for (let i = pendingOps.length - 1; i >= 0; i--) {
        if (pendingOps[i].isWheel && !pendingOps[i].fastScroll) {
          pendingOps.splice(i, 1);
        }
      }
      const fastCap = Math.max(1, Math.floor(MAX_FAST_SCROLL_WHEEL_TICKS_PER_OP));
      for (let idx = 0; idx < wheelTicks.length; idx += fastCap) {
        const chunk = wheelTicks.slice(idx, idx + fastCap);
        pendingOps.push({
          kind: 'input',
          data: chunk.join(''),
          isWheel: true,
          wheelTicks: chunk.length,
          fastScroll: true,
        });
      }
      return;
    }

    const cap = Math.max(1, Math.floor(maxWheelTicksPerOp));
    let idx = 0;
    const tail = pendingOps[pendingOps.length - 1];
    if (tail && tail.kind === 'input' && tail.isWheel && !tail.fastScroll) {
      const existingTicks = tail.wheelTicks ?? 1;
      const room = Math.max(0, cap - existingTicks);
      if (room > 0) {
        const take = Math.min(room, wheelTicks.length);
        tail.data += wheelTicks.slice(0, take).join('');
        tail.wheelTicks = existingTicks + take;
        idx += take;
      }
    }
    while (idx < wheelTicks.length) {
      const queuedWheelOps = pendingOps.reduce(
        (n, op) => n + (op.isWheel && !op.fastScroll ? 1 : 0),
        0
      );
      if (queuedWheelOps >= MAX_QUEUED_WHEEL_OPS) {
        // Bound runaway trackpad/touch backlog on slow SSH links while preserving latest direction
        const firstWheelIdx = pendingOps.findIndex((op) => op.isWheel && !op.fastScroll);
        if (firstWheelIdx >= 0) {
          pendingOps.splice(firstWheelIdx, 1);
        } else {
          break;
        }
      }
      const chunk = wheelTicks.slice(idx, idx + cap);
      pendingOps.push({
        kind: 'input',
        data: chunk.join(''),
        isWheel: true,
        wheelTicks: chunk.length,
      });
      idx += chunk.length;
    }
    return;
  }

  const tail = pendingOps[pendingOps.length - 1];
  if (
    tail &&
    tail.kind === 'input' &&
    !tail.isWheel &&
    tail.data.length + clamped.length <= MAX_ATOMIC_PASTE_CHARS
  ) {
    tail.data += clamped;
  } else {
    pendingOps.push({ kind: 'input', data: clamped });
  }
}

/**
 * Single-Pane Interactive xterm.js WebSocket endpoint (`/ws/pane-term`).
 * Streams ONLY the targeted tmux pane's screen + scrollback + exact cursor coordinates
 * and forwards raw terminal input bytes directly into that pane via `tmux send-keys -H`,
 * without ever showing sibling split panes or resizing the user's desktop tmux window.
 *
 * Protocol v2 (`?protocol=2`) emits compact line-level incremental `frame_delta` updates
 * (including scroll-shift & history shift/append detection) and supports `pause`/`resume`.
 */
export function registerPaneTermWs(
  app: FastifyInstance,
  auth: AuthService,
  monitor: MonitorEngine
): () => void {
  const cleanups = new Set<() => void>();

  app.get<{
    Querystring: { paneKey?: string; historyLines?: string; protocol?: string };
  }>('/ws/pane-term', { websocket: true }, (socket, request) => {
    if (!auth.isRequestAuthenticated(request)) {
      socket.close(4401, 'Unauthorized');
      return;
    }

    const paneKey = request.query?.paneKey;
    if (!paneKey || typeof paneKey !== 'string') {
      safeSend(socket, { type: 'error', message: 'Missing paneKey query parameter' });
      socket.close(4400, 'Missing paneKey');
      return;
    }

    const resolved = monitor.getPaneTermStreamDriver(paneKey);
    if (!resolved.ok) {
      safeSend(socket, { type: 'error', message: resolved.message });
      socket.close(resolved.code, resolved.reason);
      return;
    }

    const driver = resolved.driver;
    const targetPaneId = driver.paneId;

    const protocol: 1 | 2 = request.query?.protocol === '2' ? 2 : 1;
    const parsedHistory = Number.parseInt(String(request.query?.historyLines ?? '400'), 10);
    const historyLines = Number.isFinite(parsedHistory)
      ? Math.max(0, Math.min(1000, parsedHistory))
      : 400;

    let closed = false;
    let paused = false;
    let inFlight = false;
    let pendingPoll = false;
    let pendingForce = false;
    let lastFrameHash: string | null = null;
    let lastHistoryHash: string | null = null;
    let lastTermState: PaneTermState | null = null;
    let frameSeq = 0;
    let consecutiveErrors = 0;
    let followUpTimer: NodeJS.Timeout | null = null;
    let fastPollTimer: NodeJS.Timeout | null = null;
    let fastPollBurstToken = 0;
    let inputSeq = 0;

    const cancelFastPollBurst = (): void => {
      fastPollBurstToken += 1;
      if (fastPollTimer !== null) {
        clearTimeout(fastPollTimer);
        fastPollTimer = null;
      }
    };

    const emitFrameIfChanged = (
      frameData: Awaited<ReturnType<typeof driver.capturePaneFrame>>,
      force = false
    ): boolean => {
      if (closed) return false;
      consecutiveErrors = 0;

      const historyHash = sha1(frameData.historyAnsi);
      const mouseEnabled = Boolean(frameData.mouseEnabled);
      const mouseSgr = Boolean(frameData.mouseSgr);
      const frameHash = sha1(
        `${frameData.width}x${frameData.height}:${frameData.cursorX},${frameData.cursorY}:${frameData.cursorVisible ? 1 : 0}:${frameData.alternateOn ? 1 : 0}:${mouseEnabled ? 1 : 0}:${mouseSgr ? 1 : 0}\0${historyHash}\0${frameData.screenAnsi}`
      );

      if (!force && frameHash === lastFrameHash) {
        return false;
      }

      // A new frame arrived — cancel any remaining fast-poll retry timers immediately
      cancelFastPollBurst();

      const capturedAt = Date.now();
      lastActivityAt = capturedAt;
      const historyChanged = lastHistoryHash === null || historyHash !== lastHistoryHash;
      lastFrameHash = frameHash;
      lastHistoryHash = historyHash;

      const fullFrame: PaneTerminalFrame = {
        paneKey,
        width: frameData.width,
        height: frameData.height,
        cursorX: frameData.cursorX,
        cursorY: frameData.cursorY,
        cursorVisible: frameData.cursorVisible,
        alternateOn: frameData.alternateOn,
        mouseEnabled,
        mouseSgr,
        historyAnsi: historyChanged ? frameData.historyAnsi : '',
        screenAnsi: frameData.screenAnsi,
        capturedAt,
      };

      if (protocol === 2) {
        const nextState = createPaneTermStateFromFrame({
          ...fullFrame,
          historyAnsi: frameData.historyAnsi,
        });

        if (!force && lastTermState !== null) {
          const delta = computePaneTermDelta(
            lastTermState,
            nextState,
            frameSeq + 1,
            frameSeq,
            capturedAt
          );
          if (!delta) return false;
          frameSeq = delta.seq;
          lastTermState = nextState;
          safeSend(socket, { type: 'frame_delta', delta });
          return true;
        }

        frameSeq += 1;
        lastTermState = nextState;
        safeSend(socket, {
          type: 'frame',
          seq: frameSeq,
          historyChanged: true,
          frame: {
            ...fullFrame,
            historyAnsi: frameData.historyAnsi,
          },
        });
        return true;
      }

      safeSend(socket, {
        type: 'frame',
        historyChanged,
        frame: fullFrame,
      });
      return true;
    };

    // Ordered FIFO queue: adjacent Tier-1 raw inputs coalesce for low-latency bursts (e.g. wheel swipes),
    // while Tier-2 atomic paste operations act as strict FIFO barriers so `paste` followed by `Enter` never reorders.
    const pendingOps: PendingInputOp[] = [];
    let flushingInput = false;

    const flushPendingInput = async (): Promise<void> => {
      if (flushingInput || closed) return;
      flushingInput = true;
      try {
        while (!closed && pendingOps.length > 0) {
          const op = pendingOps.shift()!;
          if (!op.data) continue;
          paused = false;
          inputSeq += 1;

          let frameData: Awaited<ReturnType<typeof driver.capturePaneFrame>> | null = null;
          if (op.kind === 'paste') {
            if (driver.pasteTextAndCapture) {
              frameData = await driver.pasteTextAndCapture(
                targetPaneId,
                op.data,
                historyLines
              );
            } else if (driver.pasteText) {
              await driver.pasteText(targetPaneId, op.data);
            } else if (driver.sendRawInputAndCapture) {
              frameData = await driver.sendRawInputAndCapture(
                targetPaneId,
                op.data,
                historyLines
              );
            } else {
              await driver.sendRawInput(targetPaneId, op.data);
            }
          } else if (driver.sendRawInputAndCapture) {
            frameData = await driver.sendRawInputAndCapture(
              targetPaneId,
              op.data,
              historyLines
            );
          } else {
            await driver.sendRawInput(targetPaneId, op.data);
          }

          if (monitor.getPane(paneKey)?.unread) {
            monitor.setPaneRead(paneKey, false);
          }

          if (frameData) {
            const changed = emitFrameIfChanged(frameData, false);
            if (pendingOps.length === 0) {
              if (!changed) {
                // Ink/React TUIs often repaint in 25–55ms; run a short adaptive capture burst
                // that cancels early the moment frameHash changes.
                scheduleAdaptiveFastPoll(
                  driver.isLocal ? LOCAL_FAST_POLL_BURST_OFFSETS_MS : [SSH_FAST_POLL_FOLLOW_UP_MS]
                );
              } else {
                scheduleFollowUp(130);
              }
            }
          } else {
            if (op.isWheel && pendingOps.length > 0) {
              // Ensure continuous wheel bursts on non-capture drivers still stream intermediate frames
              await pollOnce(false);
            } else {
              void pollOnce(false);
              if (pendingOps.length === 0) {
                scheduleAdaptiveFastPoll(
                  driver.isLocal ? LOCAL_FAST_POLL_BURST_OFFSETS_MS : [SSH_FAST_POLL_FOLLOW_UP_MS]
                );
              }
            }
          }
        }
      } catch (err) {
        if (!closed) {
          safeSend(socket, {
            type: 'error',
            message: err instanceof Error ? err.message : 'Input send failed',
          });
        }
      } finally {
        flushingInput = false;
        if (!closed && pendingOps.length > 0) {
          void flushPendingInput();
        }
      }
    };

    const pollOnce = async (force = false): Promise<void> => {
      if (closed) return;
      if (paused && !force) return;
      if (inFlight) {
        pendingPoll = true;
        if (force) pendingForce = true;
        return;
      }
      const startSeq = inputSeq;
      inFlight = true;
      try {
        const frameData = await driver.capturePaneFrame(targetPaneId, historyLines);
        // Drop stale background poll if newer input/paste was dispatched while this capture was in flight
        if (startSeq !== inputSeq && lastFrameHash !== null) {
          return;
        }
        emitFrameIfChanged(frameData, force);
      } catch (err) {
        consecutiveErrors++;
        const errMsg = err instanceof Error ? err.message : 'Pane capture failed';
        if (/can't find pane|no such pane|no matching window|window not found/i.test(errMsg) && !closed) {
          safeSend(socket, {
            type: 'closed',
            reason: 'Pane no longer exists',
          });
          cleanup();
          try {
            socket.close(1000, 'Pane closed');
          } catch {
            // Ignore
          }
          return;
        }
        if ((consecutiveErrors === 3 || (consecutiveErrors > 3 && consecutiveErrors % 20 === 0)) && !closed) {
          safeSend(socket, {
            type: 'error',
            message: errMsg,
          });
        }
      } finally {
        inFlight = false;
        if ((pendingForce || pendingPoll) && !closed) {
          const nextForce = pendingForce;
          pendingForce = false;
          pendingPoll = false;
          if (!paused || nextForce) {
            void pollOnce(nextForce);
          }
        }
      }
    };

    const scheduleFollowUp = (delayMs: number) => {
      if (closed) return;
      if (followUpTimer !== null) {
        clearTimeout(followUpTimer);
      }
      followUpTimer = setTimeout(() => {
        followUpTimer = null;
        if (!paused && (!flushingInput || !driver.sendRawInputAndCapture)) {
          void pollOnce(false);
        }
      }, delayMs);
    };

    const scheduleAdaptiveFastPoll = (offsetsMs: readonly number[]) => {
      if (closed || paused || offsetsMs.length === 0) return;
      cancelFastPollBurst();
      const token = fastPollBurstToken;
      const startedAt = Date.now();

      const scheduleStep = (stepIdx: number) => {
        if (closed || paused || token !== fastPollBurstToken || stepIdx >= offsetsMs.length) {
          return;
        }
        const waitMs = Math.max(0, offsetsMs[stepIdx] - (Date.now() - startedAt));
        fastPollTimer = setTimeout(() => {
          fastPollTimer = null;
          if (closed || paused || token !== fastPollBurstToken) return;
          const proceed = () => {
            if (!closed && !paused && token === fastPollBurstToken && stepIdx + 1 < offsetsMs.length) {
              scheduleStep(stepIdx + 1);
            }
          };
          // If a combined send+capture op is already running, let it emit/re-arm without double-capturing
          if (flushingInput && driver.sendRawInputAndCapture) {
            proceed();
            return;
          }
          void pollOnce(false).finally(proceed);
        }, waitMs);
      };

      scheduleStep(0);
    };

    const activePollIntervalMs = driver.isLocal ? 180 : 350;
    const idlePollIntervalMs = driver.isLocal ? 450 : 750;
    const IDLE_BACKOFF_AFTER_MS = 2500;
    let lastActivityAt = Date.now();
    let pollTimer: NodeJS.Timeout | null = null;

    const scheduleNextPanePoll = () => {
      if (closed) return;
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
      }
      const nextDelay =
        Date.now() - lastActivityAt < IDLE_BACKOFF_AFTER_MS
          ? activePollIntervalMs
          : idlePollIntervalMs;
      pollTimer = setTimeout(() => {
        pollTimer = null;
        if (closed) return;
        if (paused || (flushingInput && driver.sendRawInputAndCapture)) {
          scheduleNextPanePoll();
          return;
        }
        void pollOnce(false).finally(() => {
          scheduleNextPanePoll();
        });
      }, nextDelay);
    };

    const cleanup = (closeSocket = false) => {
      if (closed) return;
      closed = true;
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      cancelFastPollBurst();
      if (followUpTimer !== null) {
        clearTimeout(followUpTimer);
        followUpTimer = null;
      }
      cleanups.delete(disposeClient);
      if (closeSocket && (socket.readyState === 0 || socket.readyState === 1)) {
        try {
          socket.close(1001, 'Server shutting down');
        } catch {
          // Ignore
        }
      }
    };
    const disposeClient = () => cleanup(true);
    cleanups.add(disposeClient);

    // Send initial frame immediately and start adaptive polling loop
    void pollOnce(true).finally(() => {
      scheduleNextPanePoll();
    });

    socket.on('message', (rawData) => {
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        const msg = JSON.parse(text) as Partial<ClientPaneTermMessage>;
        if (!msg || typeof msg.type !== 'string') return;
        if (msg.type === 'input' || msg.type === 'paste' || msg.type === 'resume') {
          lastActivityAt = Date.now();
        }

        if (msg.type === 'ping') {
          safeSend(socket, { type: 'pong', ts: Date.now() });
        } else if (msg.type === 'pause') {
          paused = true;
        } else if (msg.type === 'resume') {
          paused = false;
          void pollOnce(false);
        } else if (msg.type === 'refresh') {
          paused = false;
          void pollOnce(true);
        } else if (msg.type === 'paste' && typeof msg.data === 'string' && msg.data.length > 0) {
          pendingOps.push({ kind: 'paste', data: clampInputPayload(msg.data) });
          void flushPendingInput();
        } else if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length > 0) {
          const clamped = clampInputPayload(msg.data);
          // Inspect BEFORE coalescing so fast keystrokes (`y\r` + `y\r`) never get misclassified as paste,
          // pure wheel bursts stay capped at <= 3 ticks per op for intermediate frames, and bulk legacy
          // `input` payloads still route atomically through paste-buffer.
          enqueuePaneTermInputOp(pendingOps, clamped, MAX_COALESCED_WHEEL_TICKS_PER_OP, {
            fastScroll: msg.fastScroll === true,
          });
          void flushPendingInput();
        }
      } catch {
        // Ignore malformed message
      }
    });

    socket.on('close', () => cleanup(false));
    socket.on('error', () => cleanup(false));
  });

  return () => {
    for (const fn of Array.from(cleanups)) {
      fn();
    }
    cleanups.clear();
  };
}
