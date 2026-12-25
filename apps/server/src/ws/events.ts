import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type WebSocket from 'ws';
import {
  computeSnapshotDelta,
  isAntigravityAppPaneId,
  isStandalonePaneId,
  normalizeSnapshot,
  parsePaneKey,
  type ClientEventMessage,
  type HostInfo,
  type MonitorSnapshot,
  type NormalizedSnapshot,
  type PaneEventType,
  type PaneInfo,
  type ServerEventMessage,
  type SnapshotDelta,
} from '@agent-monitor/shared';
import type { AuthService } from '../auth.js';
import type { MonitorEngine } from '../engine/monitor.js';
import { hashText } from '../engine/state-machine.js';
import { isFeishuPaneId } from '../enrichment/feishu-agent.js';

interface EventClientState {
  socket: WebSocket;
  protocol: 1 | 2;
  hidden: boolean;
  lastSentSeq: number;
  focusedPaneKey: string | null;
  subscribedPaneKey: string | null;
  subscribedLines: number;
  lastAnsiHash: string | null;
  captureTimer: NodeJS.Timeout | null;
  captureInFlight: boolean;
}

interface DeltaHistoryEntry {
  delta: SnapshotDelta;
  encoded: string;
  stateBefore: NormalizedSnapshot;
  stateAfter: NormalizedSnapshot;
}

const STREAM_INTERVAL_MS = 350;
const SNAPSHOT_COALESCE_MS = 60;
const MAX_DELTA_HISTORY = 64;

function safeSend(socket: WebSocket, msg: ServerEventMessage): void {
  if (socket.readyState !== 1) return; // WebSocket.OPEN === 1
  try {
    socket.send(JSON.stringify(msg));
  } catch {
    // Ignore transient write errors on closing sockets
  }
}

function safeSendRaw(socket: WebSocket, encoded: string): void {
  if (socket.readyState !== 1) return;
  try {
    socket.send(encoded);
  } catch {
    // Ignore transient write errors on closing sockets
  }
}

export function registerEventsWs(
  app: FastifyInstance,
  auth: AuthService,
  monitor: MonitorEngine
): () => void {
  const clients = new Set<EventClientState>();
  const subscribedRefCounts = new Map<string, number>();

  const epoch = crypto.randomBytes(4).toString('hex');
  let currentSeq = 1;
  let currentNormalized: NormalizedSnapshot = normalizeSnapshot(monitor.getSnapshot(), {
    stripFullReplyText: true,
  });
  const deltaHistory: DeltaHistoryEntry[] = [];
  let pendingSnapshot: MonitorSnapshot | null = null;
  let coalesceTimer: NodeJS.Timeout | null = null;

  const incSubscription = (paneKey: string) => {
    const next = (subscribedRefCounts.get(paneKey) ?? 0) + 1;
    subscribedRefCounts.set(paneKey, next);
    if (next === 1) monitor.addSubscribedPane(paneKey);
  };

  const decSubscription = (paneKey: string) => {
    const prev = subscribedRefCounts.get(paneKey) ?? 0;
    if (prev <= 1) {
      subscribedRefCounts.delete(paneKey);
      monitor.removeSubscribedPane(paneKey);
    } else {
      subscribedRefCounts.set(paneKey, prev - 1);
    }
  };

  const broadcastAll = (msg: ServerEventMessage) => {
    const encoded = JSON.stringify(msg);
    for (const client of clients) {
      safeSendRaw(client.socket, encoded);
    }
  };

  const syncProtocol2Client = (
    client: EventClientState,
    clientEpoch: string | undefined,
    sinceSeq: number | undefined
  ) => {
    if (client.socket.readyState !== 1) return;

    if (clientEpoch === epoch && typeof sinceSeq === 'number' && Number.isInteger(sinceSeq)) {
      if (sinceSeq === currentSeq) {
        client.lastSentSeq = currentSeq;
        safeSend(client.socket, { type: 'sync_ok', epoch, seq: currentSeq });
        return;
      }

      if (sinceSeq > 0 && sinceSeq < currentSeq) {
        // Locate exact baseline state in deltaHistory for O(1) single-frame catch-up
        let baseState: NormalizedSnapshot | null = null;
        let matchingEntry: DeltaHistoryEntry | null = null;
        for (let i = deltaHistory.length - 1; i >= 0; i--) {
          const entry = deltaHistory[i];
          if (entry.delta.baseSeq === sinceSeq) {
            baseState = entry.stateBefore;
            if (entry.delta.seq === currentSeq) {
              matchingEntry = entry;
            }
            break;
          }
          if (entry.delta.seq === sinceSeq) {
            baseState = entry.stateAfter;
            break;
          }
        }

        if (matchingEntry) {
          client.lastSentSeq = currentSeq;
          safeSendRaw(client.socket, matchingEntry.encoded);
          return;
        }

        if (baseState) {
          const coalesced = computeSnapshotDelta(baseState, currentNormalized, currentSeq, sinceSeq, {
            suppressVolatileHostNoise: false,
          });
          if (!coalesced) {
            client.lastSentSeq = currentSeq;
            safeSend(client.socket, { type: 'sync_ok', epoch, seq: currentSeq });
            return;
          }
          client.lastSentSeq = currentSeq;
          safeSend(client.socket, { type: 'snapshot_delta', epoch, delta: coalesced.delta });
          return;
        }
      }
    }

    client.lastSentSeq = currentSeq;
    safeSend(client.socket, {
      type: 'snapshot_init',
      epoch,
      seq: currentSeq,
      state: currentNormalized,
    });
  };

  const flushSnapshotUpdate = (broadcastToClients: boolean) => {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }

    const snap = pendingSnapshot ?? monitor.getSnapshot();
    pendingSnapshot = null;

    const nextNormalized = normalizeSnapshot(snap, { stripFullReplyText: true });
    const diff = computeSnapshotDelta(
      currentNormalized,
      nextNormalized,
      currentSeq + 1,
      currentSeq,
      { suppressVolatileHostNoise: true }
    );

    if (!diff) {
      // Zero meaningful changes (e.g. only host lastSeenAt / tiny latencyMs jitter): send 0 bytes!
      return;
    }

    const prevState = currentNormalized;
    currentSeq = diff.delta.seq;
    currentNormalized = diff.effectiveState;

    const encodedDelta = JSON.stringify({
      type: 'snapshot_delta',
      epoch,
      delta: diff.delta,
    } satisfies ServerEventMessage);

    deltaHistory.push({
      delta: diff.delta,
      encoded: encodedDelta,
      stateBefore: prevState,
      stateAfter: currentNormalized,
    });
    if (deltaHistory.length > MAX_DELTA_HISTORY) {
      deltaHistory.shift();
    }

    if (!broadcastToClients || clients.size === 0) return;

    let legacyEncoded: string | null = null;
    for (const client of clients) {
      if (client.socket.readyState !== 1) continue;
      if (client.hidden) continue;

      if (client.protocol === 2) {
        if (client.lastSentSeq === diff.delta.baseSeq) {
          client.lastSentSeq = diff.delta.seq;
          safeSendRaw(client.socket, encodedDelta);
        } else {
          syncProtocol2Client(client, epoch, client.lastSentSeq);
        }
      } else {
        if (legacyEncoded === null) {
          legacyEncoded = JSON.stringify({ type: 'snapshot', data: snap } satisfies ServerEventMessage);
        }
        safeSendRaw(client.socket, legacyEncoded);
      }
    }
  };

  const onSnapshot = (snapshot: MonitorSnapshot) => {
    pendingSnapshot = snapshot;
    if (coalesceTimer) return;
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null;
      flushSnapshotUpdate(true);
    }, SNAPSHOT_COALESCE_MS);
  };

  const onPaneEvent = (ev: { event: PaneEventType; pane: PaneInfo; timestamp: number }) => {
    // Flush any pending snapshot diff immediately so clients receive up-to-date state before notification
    if (pendingSnapshot) {
      flushSnapshotUpdate(true);
    }
    // Always deliver pane_event even to hidden tabs so desktop/browser notifications & chimes work
    broadcastAll({
      type: 'pane_event',
      event: ev.event,
      pane: ev.pane,
      timestamp: ev.timestamp,
    });
  };

  const onHostStatus = (host: HostInfo) => {
    if (pendingSnapshot) {
      flushSnapshotUpdate(true);
    }
    broadcastAll({ type: 'host_status', host });
  };

  monitor.on('snapshot', onSnapshot);
  monitor.on('pane_event', onPaneEvent);
  monitor.on('host_status', onHostStatus);

  const setFocusPane = (client: EventClientState, paneKey: string | null) => {
    if (client.focusedPaneKey === paneKey) return;
    if (client.focusedPaneKey) {
      decSubscription(client.focusedPaneKey);
    }
    client.focusedPaneKey = paneKey;
    if (paneKey) {
      incSubscription(paneKey);
    }
  };

  const stopCaptureLoop = (client: EventClientState) => {
    if (client.captureTimer) {
      clearInterval(client.captureTimer);
      client.captureTimer = null;
    }
    if (client.subscribedPaneKey) {
      decSubscription(client.subscribedPaneKey);
      client.subscribedPaneKey = null;
    }
    client.lastAnsiHash = null;
  };

  const pushCapture = async (client: EventClientState, force: boolean) => {
    if (!client.subscribedPaneKey || client.socket.readyState !== 1) return;
    if (client.hidden && !force) return;
    if (client.captureInFlight) return;

    const targetKey = client.subscribedPaneKey;
    const lines = client.subscribedLines;
    client.captureInFlight = true;

    try {
      const cap = await monitor.capturePane(targetKey, lines);
      if (client.subscribedPaneKey !== targetKey || client.socket.readyState !== 1) return;

      const ansiHash = hashText(cap.ansi);
      if (force || ansiHash !== client.lastAnsiHash) {
        client.lastAnsiHash = ansiHash;
        safeSend(client.socket, {
          type: 'pane_capture',
          paneKey: cap.paneKey,
          ansi: cap.ansi,
          plain: cap.plain,
          width: cap.width,
          height: cap.height,
          capturedAt: cap.capturedAt,
        });
      }
    } catch {
      // Transient capture failure (e.g. pane exited or SSH hiccup) — skip tick
    } finally {
      client.captureInFlight = false;
    }
  };

  const setSubscription = (client: EventClientState, paneKey: string | null, lines?: number) => {
    const normalizedLines =
      typeof lines === 'number' && Number.isFinite(lines)
        ? Math.max(50, Math.min(2000, Math.floor(lines)))
        : 300;

    if (client.subscribedPaneKey === paneKey && client.subscribedLines === normalizedLines) {
      if (paneKey) {
        void pushCapture(client, true);
      }
      return;
    }

    stopCaptureLoop(client);

    if (!paneKey) return;

    const parsedSub = parsePaneKey(paneKey);
    if (
      parsedSub &&
      (isStandalonePaneId(parsedSub.paneId) ||
        isAntigravityAppPaneId(parsedSub.paneId) ||
        (parsedSub.hostId === 'local' && isFeishuPaneId(parsedSub.paneId)))
    ) {
      return;
    }

    client.subscribedPaneKey = paneKey;
    client.subscribedLines = normalizedLines;
    incSubscription(paneKey);

    void pushCapture(client, true);
    client.captureTimer = setInterval(() => {
      void pushCapture(client, false);
    }, STREAM_INTERVAL_MS);
  };

  app.get<{
    Querystring: { protocol?: string; epoch?: string; sinceSeq?: string };
  }>('/ws/events', { websocket: true }, (socket, request) => {
    if (!auth.isRequestAuthenticated(request)) {
      socket.close(4401, 'Unauthorized');
      return;
    }

    const protocol: 1 | 2 = request.query?.protocol === '2' ? 2 : 1;
    const reqEpoch = typeof request.query?.epoch === 'string' ? request.query.epoch : undefined;
    const parsedSince =
      request.query?.sinceSeq !== undefined
        ? Number.parseInt(request.query.sinceSeq, 10)
        : Number.NaN;
    const reqSinceSeq = Number.isFinite(parsedSince) ? parsedSince : undefined;

    // Bring server delta baseline up to date before sending initial sync
    flushSnapshotUpdate(false);

    const client: EventClientState = {
      socket,
      protocol,
      hidden: false,
      lastSentSeq: 0,
      focusedPaneKey: null,
      subscribedPaneKey: null,
      subscribedLines: 300,
      lastAnsiHash: null,
      captureTimer: null,
      captureInFlight: false,
    };

    clients.add(client);

    if (protocol === 2) {
      syncProtocol2Client(client, reqEpoch, reqSinceSeq);
    } else {
      safeSend(socket, { type: 'snapshot', data: monitor.getSnapshot() });
    }

    socket.on('message', (rawData) => {
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        const msg = JSON.parse(text) as Partial<ClientEventMessage>;
        if (!msg || typeof msg.type !== 'string') return;

        if (msg.type === 'subscribe_pane') {
          const paneKey = typeof msg.paneKey === 'string' && msg.paneKey ? msg.paneKey : null;
          setSubscription(client, paneKey, msg.lines);
        } else if (msg.type === 'focus_pane') {
          const paneKey = typeof msg.paneKey === 'string' && msg.paneKey ? msg.paneKey : null;
          setFocusPane(client, paneKey);
        } else if (msg.type === 'visibility') {
          const nextHidden = Boolean(msg.hidden);
          const wasHidden = client.hidden;
          client.hidden = nextHidden;
          if (wasHidden && !nextHidden) {
            flushSnapshotUpdate(false);
            if (client.protocol === 2) {
              syncProtocol2Client(
                client,
                typeof msg.epoch === 'string' ? msg.epoch : epoch,
                typeof msg.sinceSeq === 'number' ? msg.sinceSeq : client.lastSentSeq
              );
            } else {
              safeSend(socket, { type: 'snapshot', data: monitor.getSnapshot() });
            }
            if (client.subscribedPaneKey) {
              void pushCapture(client, false);
            }
          }
        } else if (msg.type === 'resync') {
          flushSnapshotUpdate(false);
          if (client.protocol === 2) {
            syncProtocol2Client(
              client,
              typeof msg.epoch === 'string' ? msg.epoch : undefined,
              typeof msg.sinceSeq === 'number' ? msg.sinceSeq : undefined
            );
          } else {
            safeSend(socket, { type: 'snapshot', data: monitor.getSnapshot() });
          }
        } else if (msg.type === 'request_snapshot') {
          flushSnapshotUpdate(false);
          if (client.protocol === 2) {
            client.lastSentSeq = currentSeq;
            safeSend(socket, {
              type: 'snapshot_init',
              epoch,
              seq: currentSeq,
              state: currentNormalized,
            });
          } else {
            safeSend(socket, { type: 'snapshot', data: monitor.getSnapshot() });
          }
        } else if (msg.type === 'ping') {
          safeSend(socket, { type: 'pong', timestamp: Date.now() });
        }
      } catch {
        // Ignore malformed client messages
      }
    });

    const cleanup = () => {
      setFocusPane(client, null);
      stopCaptureLoop(client);
      clients.delete(client);
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  // Dispose hook for server shutdown
  return () => {
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
    monitor.off('snapshot', onSnapshot);
    monitor.off('pane_event', onPaneEvent);
    monitor.off('host_status', onHostStatus);
    for (const client of clients) {
      setFocusPane(client, null);
      stopCaptureLoop(client);
      try {
        client.socket.close(1001, 'Server shutting down');
      } catch {
        // Ignore
      }
    }
    clients.clear();
  };
}
