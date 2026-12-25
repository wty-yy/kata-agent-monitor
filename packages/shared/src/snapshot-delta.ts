import type {
  AttentionBucket,
  AttentionItem,
  HostInfo,
  HostTree,
  MonitorSnapshot,
  PaneInfo,
  TmuxSessionTree,
  TmuxWindowTree,
} from './types.js';

export interface CompactAttentionItem {
  paneKey: string;
  bucket: AttentionBucket;
  priorityScore: number;
}

export interface NormalizedSnapshot {
  hosts: Record<string, HostInfo>;
  hostOrder: string[];
  panes: Record<string, PaneInfo>;
  sessionAttached: Record<string, boolean>;
  windowActive: Record<string, boolean>;
  attentionQueue: CompactAttentionItem[];
  updatedAt: number;
}

export interface PaneFieldPatch {
  [field: string]: unknown;
  $unset?: string[];
}

export interface SnapshotDelta {
  seq: number;
  baseSeq: number;
  updatedAt: number;
  hostOrder?: string[];
  addedHosts?: HostInfo[];
  removedHosts?: string[];
  hostPatches?: Record<string, Partial<HostInfo>>;
  addedPanes?: PaneInfo[];
  removedPanes?: string[];
  panePatches?: Record<string, PaneFieldPatch>;
  sessionAttachedPatch?: Record<string, boolean | null>;
  windowActivePatch?: Record<string, boolean | null>;
  attentionQueue?: CompactAttentionItem[];
}

export interface ComputeSnapshotDeltaOptions {
  /**
   * Suppresses standalone host updates when ONLY `lastSeenAt` ticked (non-null -> non-null)
   * and/or `latencyMs` drifted by less than `latencyThresholdMs` and `latencyRelativeThreshold`.
   * Defaults to `true`.
   */
  suppressVolatileHostNoise?: boolean;
  latencyThresholdMs?: number;
  latencyRelativeThreshold?: number;
}

export interface ComputeSnapshotDeltaResult {
  delta: SnapshotDelta;
  effectiveState: NormalizedSnapshot;
}

export type ApplySnapshotDeltaResult =
  | { ok: true; seq: number; state: NormalizedSnapshot }
  | { ok: false; reason: 'seq_mismatch' };

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (typeof a !== 'object') return false;

  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;

  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i];
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false;
    if (!deepEqual(objA[k], objB[k])) return false;
  }
  return true;
}

export function stripPaneFullReplyText(pane: PaneInfo): PaneInfo {
  const reply = pane.latestReply;
  if (!reply || !reply.fullText) return pane;
  const hasLongerFullText = reply.fullText !== reply.preview;
  return {
    ...pane,
    latestReply: {
      ...reply,
      fullText: '',
      ...(hasLongerFullText ? { hasFullText: true } : {}),
    },
  };
}

export function normalizeSnapshot(
  snapshot: MonitorSnapshot,
  options?: { stripFullReplyText?: boolean }
): NormalizedSnapshot {
  const stripFull = options?.stripFullReplyText === true;
  const hosts: Record<string, HostInfo> = {};
  const hostOrder: string[] = [];
  const panes: Record<string, PaneInfo> = {};
  const sessionAttached: Record<string, boolean> = {};
  const windowActive: Record<string, boolean> = {};

  for (const host of snapshot.hosts) {
    hosts[host.id] = host;
    hostOrder.push(host.id);
  }

  for (const tree of snapshot.trees) {
    if (!hosts[tree.host.id]) {
      hosts[tree.host.id] = tree.host;
      hostOrder.push(tree.host.id);
    }
    for (const sess of tree.sessions) {
      sessionAttached[`${tree.host.id}::${sess.sessionId}`] = sess.attached;
      for (const win of sess.windows) {
        windowActive[`${tree.host.id}::${win.windowId}`] = win.active;
        for (const pane of win.panes) {
          panes[pane.key] = stripFull ? stripPaneFullReplyText(pane) : pane;
        }
      }
    }
  }

  const attentionQueue: CompactAttentionItem[] = snapshot.attentionQueue.map((item) => ({
    paneKey: item.paneKey,
    bucket: item.bucket,
    priorityScore: item.priorityScore,
  }));

  return {
    hosts,
    hostOrder,
    panes,
    sessionAttached,
    windowActive,
    attentionQueue,
    updatedAt: snapshot.updatedAt,
  };
}

function isPaneActivelyWorkingShared(pane: Pick<PaneInfo, 'status' | 'goalProgress'>): boolean {
  return (
    pane.status === 'running' ||
    pane.status === 'monitoring' ||
    Boolean(pane.goalProgress?.active)
  );
}

function hasUnreadMonitoringReplyShared(
  pane: Pick<PaneInfo, 'status' | 'unread' | 'monitoringReplyUnread' | 'goalProgress'>
): boolean {
  return (
    pane.status !== 'running' &&
    pane.status !== 'needs_attention' &&
    Boolean(pane.unread) &&
    Boolean(pane.monitoringReplyUnread) &&
    (pane.status === 'monitoring' || Boolean(pane.goalProgress?.active))
  );
}

function buildHostSessionTrees(
  hostId: string,
  panes: PaneInfo[],
  sessionAttached: Record<string, boolean>,
  windowActive: Record<string, boolean>
): TmuxSessionTree[] {
  const sessionMap = new Map<
    string,
    {
      sessionId: string;
      sessionName: string;
      attached: boolean;
      tmuxSocket?: string;
      windows: Map<
        string,
        {
          windowId: string;
          windowIndex: number;
          windowName: string;
          active: boolean;
          panes: PaneInfo[];
        }
      >;
    }
  >();

  for (const pane of panes) {
    let sess = sessionMap.get(pane.sessionId);
    if (!sess) {
      sess = {
        sessionId: pane.sessionId,
        sessionName: pane.sessionName,
        attached: sessionAttached[`${hostId}::${pane.sessionId}`] ?? false,
        ...(pane.tmuxSocket ? { tmuxSocket: pane.tmuxSocket } : {}),
        windows: new Map(),
      };
      sessionMap.set(pane.sessionId, sess);
    }

    let win = sess.windows.get(pane.windowId);
    if (!win) {
      win = {
        windowId: pane.windowId,
        windowIndex: pane.windowIndex,
        windowName: pane.windowName,
        active: windowActive[`${hostId}::${pane.windowId}`] ?? false,
        panes: [],
      };
      sess.windows.set(pane.windowId, win);
    }

    win.panes.push(pane);
  }

  const sessions: TmuxSessionTree[] = [];

  for (const sess of sessionMap.values()) {
    const windows: TmuxWindowTree[] = [];
    let sessUnread = 0;
    let sessAttention = 0;
    let sessRunning = 0;
    let sessMonitoring = 0;
    let sessAgents = 0;
    let sessTotal = 0;
    let sessArchived = 0;

    for (const win of sess.windows.values()) {
      win.panes.sort((a, b) => a.paneIndex - b.paneIndex);
      let unreadCount = 0;
      let attentionCount = 0;
      let runningCount = 0;
      let monitoringCount = 0;
      let agentPaneCount = 0;
      let activePaneCount = 0;
      let archivedCount = 0;

      for (const pane of win.panes) {
        if (pane.archived) {
          archivedCount++;
          continue;
        }
        activePaneCount++;
        if (
          hasUnreadMonitoringReplyShared(pane) ||
          (!isPaneActivelyWorkingShared(pane) && pane.status !== 'needs_attention' && pane.unread)
        ) {
          unreadCount++;
        }
        if (pane.status === 'needs_attention') attentionCount++;
        if (pane.isAgent && pane.status === 'running') runningCount++;
        if (
          pane.status === 'monitoring' ||
          (pane.status !== 'needs_attention' &&
            !(pane.isAgent && pane.status === 'running') &&
            Boolean(pane.goalProgress?.active))
        ) {
          monitoringCount++;
        }
        if (pane.isAgent) agentPaneCount++;
      }

      sessUnread += unreadCount;
      sessAttention += attentionCount;
      sessRunning += runningCount;
      sessMonitoring += monitoringCount;
      sessAgents += agentPaneCount;
      sessTotal += activePaneCount;
      sessArchived += archivedCount;

      windows.push({
        windowId: win.windowId,
        windowIndex: win.windowIndex,
        windowName: win.windowName,
        active: win.active,
        panes: win.panes,
        unreadCount,
        attentionCount,
        runningCount,
        monitoringCount,
        agentPaneCount,
        ...(archivedCount > 0 ? { archivedCount } : {}),
      });
    }

    windows.sort((a, b) => a.windowIndex - b.windowIndex);

    sessions.push({
      sessionId: sess.sessionId,
      sessionName: sess.sessionName,
      attached: sess.attached,
      ...(sess.tmuxSocket ? { tmuxSocket: sess.tmuxSocket } : {}),
      windows,
      unreadCount: sessUnread,
      attentionCount: sessAttention,
      runningCount: sessRunning,
      monitoringCount: sessMonitoring,
      agentPaneCount: sessAgents,
      totalPaneCount: sessTotal,
      ...(sessArchived > 0 ? { archivedCount: sessArchived } : {}),
    });
  }

  sessions.sort((a, b) =>
    a.sessionName.localeCompare(b.sessionName, undefined, { numeric: true, sensitivity: 'base' })
  );
  return sessions;
}

export function materializeSnapshot(state: NormalizedSnapshot): MonitorSnapshot {
  const panesByHost = new Map<string, PaneInfo[]>();
  for (const pane of Object.values(state.panes)) {
    let list = panesByHost.get(pane.hostId);
    if (!list) {
      list = [];
      panesByHost.set(pane.hostId, list);
    }
    list.push(pane);
  }

  const hosts: HostInfo[] = [];
  const trees: HostTree[] = [];

  for (const hostId of state.hostOrder) {
    const host = state.hosts[hostId];
    if (!host) continue;
    hosts.push(host);
    const hostPanes = panesByHost.get(hostId) ?? [];
    trees.push({
      host,
      sessions: buildHostSessionTrees(hostId, hostPanes, state.sessionAttached, state.windowActive),
    });
  }

  const attentionQueue: AttentionItem[] = [];
  for (const item of state.attentionQueue) {
    const pane = state.panes[item.paneKey];
    if (!pane || pane.archived) continue;
    attentionQueue.push({
      paneKey: item.paneKey,
      bucket: item.bucket,
      priorityScore: item.priorityScore,
      pane,
    });
  }

  return {
    hosts,
    trees,
    attentionQueue,
    updatedAt: state.updatedAt,
  };
}

function isSignificantLatencyChange(
  prevLatency: number | null,
  nextLatency: number | null,
  absThreshold: number,
  relThreshold: number
): boolean {
  if (prevLatency === nextLatency) return false;
  if (prevLatency === null || nextLatency === null) return true;
  const diff = Math.abs(nextLatency - prevLatency);
  if (diff >= absThreshold) return true;
  const base = Math.max(1, Math.abs(prevLatency));
  return diff / base >= relThreshold && diff >= 4;
}

function diffHost(
  prev: HostInfo,
  next: HostInfo,
  opts: Required<ComputeSnapshotDeltaOptions>
): Partial<HostInfo> | null {
  const patch: Record<string, unknown> = {};
  let hasNonVolatileChange = false;
  let latencyChangedSignificantly = false;
  let lastSeenNullToggled = false;

  const prevRec = prev as unknown as Record<string, unknown>;
  const nextRec = next as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(prevRec), ...Object.keys(nextRec)]);

  for (const key of keys) {
    const a = prevRec[key];
    const b = nextRec[key];
    if (deepEqual(a, b)) continue;

    if (key === 'lastSeenAt') {
      if ((a === null) !== (b === null)) {
        lastSeenNullToggled = true;
      }
      if (!opts.suppressVolatileHostNoise || lastSeenNullToggled) {
        patch[key] = b;
      }
      continue;
    }

    if (key === 'latencyMs') {
      latencyChangedSignificantly = isSignificantLatencyChange(
        (a as number | null) ?? null,
        (b as number | null) ?? null,
        opts.latencyThresholdMs,
        opts.latencyRelativeThreshold
      );
      if (!opts.suppressVolatileHostNoise || latencyChangedSignificantly) {
        patch[key] = b;
      }
      continue;
    }

    hasNonVolatileChange = true;
    patch[key] = b;
  }

  if (!hasNonVolatileChange && !latencyChangedSignificantly && !lastSeenNullToggled) {
    if (!opts.suppressVolatileHostNoise && Object.keys(patch).length > 0) {
      return patch as Partial<HostInfo>;
    }
    return null;
  }

  // When a real host change occurred, also include fresh latencyMs if it changed
  if (hasNonVolatileChange && prev.latencyMs !== next.latencyMs) {
    patch.latencyMs = next.latencyMs;
  }

  return Object.keys(patch).length > 0 ? (patch as Partial<HostInfo>) : null;
}

function diffPane(prev: PaneInfo, next: PaneInfo): PaneFieldPatch | null {
  const prevRec = prev as unknown as Record<string, unknown>;
  const nextRec = next as unknown as Record<string, unknown>;
  const patch: PaneFieldPatch = {};
  const unset: string[] = [];
  let changed = false;

  for (const key of Object.keys(nextRec)) {
    const nextVal = nextRec[key];
    const prevVal = prevRec[key];
    if (!deepEqual(prevVal, nextVal)) {
      if (nextVal === undefined) {
        if (Object.prototype.hasOwnProperty.call(prevRec, key) && prevVal !== undefined) {
          unset.push(key);
          changed = true;
        }
      } else {
        patch[key] = nextVal;
        changed = true;
      }
    }
  }

  for (const key of Object.keys(prevRec)) {
    if (!Object.prototype.hasOwnProperty.call(nextRec, key) && prevRec[key] !== undefined) {
      unset.push(key);
      changed = true;
    }
  }

  if (!changed) return null;
  if (unset.length > 0) {
    patch.$unset = unset;
  }
  return patch;
}

function diffBooleanRecord(
  prev: Record<string, boolean>,
  next: Record<string, boolean>
): Record<string, boolean | null> | null {
  const patch: Record<string, boolean | null> = {};
  let changed = false;

  for (const [k, v] of Object.entries(next)) {
    if (prev[k] !== v) {
      patch[k] = v;
      changed = true;
    }
  }
  for (const k of Object.keys(prev)) {
    if (!Object.prototype.hasOwnProperty.call(next, k)) {
      patch[k] = null;
      changed = true;
    }
  }

  return changed ? patch : null;
}

function attentionQueuesEqual(a: CompactAttentionItem[], b: CompactAttentionItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].paneKey !== b[i].paneKey ||
      a[i].bucket !== b[i].bucket ||
      a[i].priorityScore !== b[i].priorityScore
    ) {
      return false;
    }
  }
  return true;
}

export function computeSnapshotDelta(
  prev: NormalizedSnapshot,
  next: NormalizedSnapshot,
  seq: number,
  baseSeq: number,
  options?: ComputeSnapshotDeltaOptions
): ComputeSnapshotDeltaResult | null {
  const opts: Required<ComputeSnapshotDeltaOptions> = {
    suppressVolatileHostNoise: options?.suppressVolatileHostNoise ?? true,
    latencyThresholdMs: options?.latencyThresholdMs ?? 10,
    latencyRelativeThreshold: options?.latencyRelativeThreshold ?? 0.25,
  };

  const delta: SnapshotDelta = {
    seq,
    baseSeq,
    updatedAt: next.updatedAt,
  };
  let hasChange = false;

  // 1. Hosts diff
  const addedHosts: HostInfo[] = [];
  const removedHosts: string[] = [];
  const hostPatches: Record<string, Partial<HostInfo>> = {};

  for (const hostId of Object.keys(next.hosts)) {
    const prevHost = prev.hosts[hostId];
    const nextHost = next.hosts[hostId];
    if (!prevHost) {
      addedHosts.push(nextHost);
      hasChange = true;
    } else {
      const hp = diffHost(prevHost, nextHost, opts);
      if (hp) {
        hostPatches[hostId] = hp;
        hasChange = true;
      }
    }
  }
  for (const hostId of Object.keys(prev.hosts)) {
    if (!next.hosts[hostId]) {
      removedHosts.push(hostId);
      hasChange = true;
    }
  }

  if (addedHosts.length > 0) delta.addedHosts = addedHosts;
  if (removedHosts.length > 0) delta.removedHosts = removedHosts;
  if (Object.keys(hostPatches).length > 0) delta.hostPatches = hostPatches;

  if (!deepEqual(prev.hostOrder, next.hostOrder)) {
    delta.hostOrder = [...next.hostOrder];
    hasChange = true;
  }

  // 2. Panes diff
  const addedPanes: PaneInfo[] = [];
  const removedPanes: string[] = [];
  const panePatches: Record<string, PaneFieldPatch> = {};

  for (const paneKey of Object.keys(next.panes)) {
    const prevPane = prev.panes[paneKey];
    const nextPane = next.panes[paneKey];
    if (!prevPane) {
      addedPanes.push(nextPane);
      hasChange = true;
    } else {
      const pp = diffPane(prevPane, nextPane);
      if (pp) {
        panePatches[paneKey] = pp;
        hasChange = true;
      }
    }
  }
  for (const paneKey of Object.keys(prev.panes)) {
    if (!next.panes[paneKey]) {
      removedPanes.push(paneKey);
      hasChange = true;
    }
  }

  if (addedPanes.length > 0) delta.addedPanes = addedPanes;
  if (removedPanes.length > 0) delta.removedPanes = removedPanes;
  if (Object.keys(panePatches).length > 0) delta.panePatches = panePatches;

  // 3. Session & window metadata flags
  const sessPatch = diffBooleanRecord(prev.sessionAttached, next.sessionAttached);
  if (sessPatch) {
    delta.sessionAttachedPatch = sessPatch;
    hasChange = true;
  }
  const winPatch = diffBooleanRecord(prev.windowActive, next.windowActive);
  if (winPatch) {
    delta.windowActivePatch = winPatch;
    hasChange = true;
  }

  // 4. Attention queue
  if (!attentionQueuesEqual(prev.attentionQueue, next.attentionQueue)) {
    delta.attentionQueue = next.attentionQueue;
    hasChange = true;
  }

  if (!hasChange) return null;

  // Apply the delta onto `prev` so `effectiveState` matches client state bit-for-bit
  // (preserving exact baselines for any suppressed volatile host fields).
  const applied = applySnapshotDelta(prev, baseSeq, delta);
  if (!applied.ok) {
    throw new Error('Internal invariant violation: freshly computed delta failed to apply');
  }

  return {
    delta,
    effectiveState: applied.state,
  };
}

export function applySnapshotDelta(
  prev: NormalizedSnapshot,
  prevSeq: number,
  delta: SnapshotDelta
): ApplySnapshotDeltaResult {
  if (delta.baseSeq !== prevSeq) {
    return { ok: false, reason: 'seq_mismatch' };
  }

  let hosts = prev.hosts;
  if (delta.addedHosts || delta.removedHosts || delta.hostPatches) {
    hosts = { ...prev.hosts };
    if (delta.removedHosts) {
      for (const id of delta.removedHosts) {
        delete hosts[id];
      }
    }
    if (delta.addedHosts) {
      for (const h of delta.addedHosts) {
        hosts[h.id] = h;
      }
    }
    if (delta.hostPatches) {
      for (const [id, patch] of Object.entries(delta.hostPatches)) {
        const existing = hosts[id];
        if (existing) {
          hosts[id] = { ...existing, ...patch };
        }
      }
    }
  }

  const hostOrder = delta.hostOrder ? [...delta.hostOrder] : prev.hostOrder;

  let panes = prev.panes;
  if (delta.addedPanes || delta.removedPanes || delta.panePatches) {
    panes = { ...prev.panes };
    if (delta.removedPanes) {
      for (const key of delta.removedPanes) {
        delete panes[key];
      }
    }
    if (delta.addedPanes) {
      for (const p of delta.addedPanes) {
        panes[p.key] = p;
      }
    }
    if (delta.panePatches) {
      for (const [key, patch] of Object.entries(delta.panePatches)) {
        const existing = panes[key];
        if (!existing) continue;
        const nextPane: Record<string, unknown> = { ...existing };
        for (const [field, val] of Object.entries(patch)) {
          if (field === '$unset') continue;
          nextPane[field] = val;
        }
        if (Array.isArray(patch.$unset)) {
          for (const field of patch.$unset) {
            delete nextPane[field];
          }
        }
        panes[key] = nextPane as unknown as PaneInfo;
      }
    }
  }

  let sessionAttached = prev.sessionAttached;
  if (delta.sessionAttachedPatch) {
    sessionAttached = { ...prev.sessionAttached };
    for (const [k, v] of Object.entries(delta.sessionAttachedPatch)) {
      if (v === null) {
        delete sessionAttached[k];
      } else {
        sessionAttached[k] = v;
      }
    }
  }

  let windowActive = prev.windowActive;
  if (delta.windowActivePatch) {
    windowActive = { ...prev.windowActive };
    for (const [k, v] of Object.entries(delta.windowActivePatch)) {
      if (v === null) {
        delete windowActive[k];
      } else {
        windowActive[k] = v;
      }
    }
  }

  const attentionQueue = delta.attentionQueue ? delta.attentionQueue : prev.attentionQueue;

  return {
    ok: true,
    seq: delta.seq,
    state: {
      hosts,
      hostOrder,
      panes,
      sessionAttached,
      windowActive,
      attentionQueue,
      updatedAt: delta.updatedAt,
    },
  };
}
