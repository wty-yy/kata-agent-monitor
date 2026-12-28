import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AntigravityAppPaneMeta,
  AntigravityAppTranscriptResponse,
  AppSettings,
  ConversationTranscriptResponse,
  CreateHostRequest,
  FeishuCardActionRequest,
  FeishuCardActionResponse,
  HostAgyVariantsResponse,
  HostInfo,
  HostPathsResponse,
  HostTree,
  MonitorSnapshot,
  MovePaneRequest,
  MovePaneResponse,
  NewTmuxTargetMode,
  NewWindowRequest,
  NewWindowResponse,
  OpenFeishuInTmuxRequest,
  OpenFeishuInTmuxResponse,
  PaneCaptureResponse,
  PaneEventType,
  PaneInfo,
  PaneSourceKind,
  RenameSessionRequest,
  SendFeishuMessageResponse,
  SshConfigHost,
  StandaloneTranscriptResponse,
  SwitchAgyRequest,
  SwitchAgyResponse,
  TestWebhookResponse,
  UpdateFeishuSessionRequest,
  UpdateHostRequest,
} from '@agent-monitor/shared';
import {
  ANTIGRAVITY_APP_SESSION_ID,
  ANTIGRAVITY_APP_SESSION_NAME,
  KITTY_SESSION_ID,
  KITTY_SESSION_NAME,
  STANDALONE_SESSION_ID,
  STANDALONE_SESSION_NAME,
  evaluateConversationArchive,
  isAgyAgentKind,
  isAntigravityAppPaneId,
  isKittyPaneId,
  isPersistentConversationSource,
  isStandalonePaneId,
  isTmuxPaneIdOrScoped,
  isValidAgyVariantName,
  isVirtualSessionId,
  isVirtualSessionName,
  makePaneKey,
  parseAntigravityAppPaneId,
  parsePaneKey,
  parseScopedTmuxPaneId,
  parseScopedTmuxWindowId,
} from '@agent-monitor/shared';
import type { AppDatabase, PersistedPaneState, StoredHost } from '../db.js';
import {
  LocalKittyDriver,
  type KittyListWindowsOptions,
  type KittyRawWindow,
} from '../drivers/local-kitty.js';
import { LocalTmuxDriver } from '../drivers/local-tmux.js';
import {
  AgySwitchError,
  AgyVariantCache,
  discoverLocalAgyVariants,
  executeAgySwitch,
  type AgySwitchTimings,
} from '../drivers/agy-switch.js';
import { parseSshConfig } from '../drivers/ssh-config.js';
import { SshTmuxDriver } from '../drivers/ssh-tmux.js';
import { delay, shellQuote } from '../drivers/tmux-parser.js';
import type {
  CaptureResult,
  HostDriver,
  PaneFrameResult,
  PasteImageResult,
  RawTmuxPane,
  TmuxWindowSizeMode,
  WindowResizeResult,
} from '../drivers/types.js';
import {
  agyVariantToAgentKind,
  detectAgent,
  detectAgentAsync,
  invalidateAgentDetectionCache,
  resolvePaneAgyVariant,
} from '../enrichment/agent-detector.js';
import { AgyEnricher } from '../enrichment/agy-enricher.js';
import {
  AntigravityAppMonitor,
  type AntigravityAppSession,
  type AntigravityAppTranscriptOptions,
} from '../enrichment/antigravity-app.js';
import { ClaudeCodexEnricher } from '../enrichment/claude-codex-enricher.js';
import {
  FEISHU_SESSION_ID,
  FEISHU_SESSION_NAME,
  FEISHU_WINDOW_ID,
  FEISHU_WINDOW_NAME,
  FeishuAgentMonitor,
  computeFeishuSessionSortTimestamp,
  isFeishuPaneId,
  resolveFeishuDisplayTitle,
} from '../enrichment/feishu-agent.js';
import {
  StandaloneAgentMonitor,
  type StandaloneAgentSession,
  type StandaloneExcludeContext,
} from '../enrichment/standalone-agent.js';
import { WebhookDispatcher } from '../webhook.js';
import {
  assembleSnapshot,
  buildPersistedPanePatch,
  buildSessionTrees,
  computeHostStats,
  evaluatePaneTransition,
  type NativeEnrichmentSignal,
  type PaneRuntimeState,
} from './state-machine.js';

const MAX_ARCHIVED_PERSISTENT_PER_SOURCE = 120;
const LOCAL_KITTY_IDLE_POLL_MS = 3_000;
const LOCAL_STANDALONE_EMPTY_POLL_MS = 6_000;
const LOCAL_STANDALONE_ACTIVE_POLL_MS = 4_500;
const LOCAL_ANTIGRAVITY_APP_IDLE_POLL_MS = 4_500;
const LOCAL_ANTIGRAVITY_APP_ACTIVE_POLL_MS = 2_500;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const NON_TMUX_MOVE_TARGET_SESSIONS: ReadonlySet<string> = new Set([
  ANTIGRAVITY_APP_SESSION_NAME,
  ANTIGRAVITY_APP_SESSION_ID,
  FEISHU_SESSION_NAME,
  FEISHU_SESSION_ID,
  KITTY_SESSION_NAME,
  KITTY_SESSION_ID,
  'kitty-native',
  '$kitty-native',
  STANDALONE_SESSION_NAME,
  STANDALONE_SESSION_ID,
  'standalone-agents',
  '$standalone-agents',
]);

export interface ArchiveStalePanesOptions {
  olderThanDays: number;
  sourceKind?: PaneSourceKind;
  hostId?: string;
}

export interface ArchiveStalePanesResult {
  archivedCount: number;
  archivedKeys: string[];
}

export interface KittyDriverLike {
  listWindows(opts?: KittyListWindowsOptions): Promise<KittyRawWindow[]>;
  getManagedPids(): Set<number>;
  getActiveSocketKittyPids(): Set<number>;
  captureWindow(paneId: string, lines?: number): Promise<CaptureResult>;
  captureWindowFrame(paneId: string, historyLines?: number): Promise<PaneFrameResult>;
  sendText(paneId: string, text: string, submit?: boolean): Promise<void>;
  sendRawInput(paneId: string, data: string): Promise<void>;
  sendRawInputAndCapture?(
    paneId: string,
    data: string,
    historyLines?: number
  ): Promise<PaneFrameResult>;
  pasteText(paneId: string, text: string): Promise<void>;
  pasteTextAndCapture?(
    paneId: string,
    text: string,
    historyLines?: number
  ): Promise<PaneFrameResult>;
  sendKey(paneId: string, tmuxKey: string): Promise<void>;
  pasteImage?(paneId: string, imageBytes: Buffer, mimeType: string): Promise<PasteImageResult>;
  closeWindow(paneId: string): Promise<void>;
  dispose?(): Promise<void>;
}

export interface StandaloneMonitorLike {
  listAgents(
    exclude: StandaloneExcludeContext,
    agyEnricher?: AgyEnricher
  ): StandaloneAgentSession[] | Promise<StandaloneAgentSession[]>;
  listAgentsAsync?(
    exclude: StandaloneExcludeContext,
    agyEnricher?: AgyEnricher
  ): Promise<StandaloneAgentSession[]>;
  readTranscript(
    paneKey: string,
    paneId: string,
    agyEnricher?: AgyEnricher,
    maxTurns?: number
  ): StandaloneTranscriptResponse;
  close?(): void;
}

export interface AntigravityAppMonitorLike {
  isAvailable(): boolean;
  listSessions(excludeConversationIds?: ReadonlySet<string>): AntigravityAppSession[];
  listSessionsAsync?(excludeConversationIds?: ReadonlySet<string>): Promise<AntigravityAppSession[]>;
  getTranscript(
    conversationId: string,
    options?: AntigravityAppTranscriptOptions
  ): AntigravityAppTranscriptResponse | null;
  close?(): void;
}

export interface PaneTermStreamDriver {
  readonly isLocal: boolean;
  readonly paneId: string;
  capturePaneFrame(paneId: string, historyLines?: number): Promise<PaneFrameResult>;
  sendRawInput(paneId: string, data: string): Promise<void>;
  sendRawInputAndCapture?(
    paneId: string,
    data: string,
    historyLines?: number
  ): Promise<PaneFrameResult>;
  pasteText?(paneId: string, text: string): Promise<void>;
  pasteTextAndCapture?(
    paneId: string,
    text: string,
    historyLines?: number
  ): Promise<PaneFrameResult>;
}

export type ResolvePaneTermStreamResult =
  | { ok: true; driver: PaneTermStreamDriver }
  | { ok: false; code: number; reason: string; message: string };

export interface MonitorEngineOptions {
  db: AppDatabase;
  dataDir?: string;
  localDriver?: HostDriver;
  kittyDriver?: KittyDriverLike | null;
  standaloneMonitor?: StandaloneMonitorLike | null;
  antigravityAppMonitor?: AntigravityAppMonitorLike | null;
  agyEnricher?: AgyEnricher;
  claudeCodexEnricher?: ClaudeCodexEnricher;
  feishuMonitor?: FeishuAgentMonitor | null;
  agySwitchTimings?: AgySwitchTimings;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
  };
}

interface HostPollCache {
  hostInfo: HostInfo;
  panes: PaneInfo[];
  rawSessionAttached: Map<string, boolean>;
  rawWindowActive: Map<string, boolean>;
  hydrated: boolean;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;

  async function run(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => run());
  await Promise.all(workers);
  return results;
}

export class MonitorEngine extends EventEmitter {
  private readonly db: AppDatabase;
  private readonly sshControlDir: string;
  private readonly localDriver: HostDriver;
  private readonly kittyDriver: KittyDriverLike | null;
  private readonly standaloneMonitor: StandaloneMonitorLike | null;
  private readonly antigravityAppMonitor: AntigravityAppMonitorLike | null;
  private readonly sshDrivers = new Map<string, SshTmuxDriver>();
  private readonly agyEnricher: AgyEnricher;
  private readonly claudeCodexEnricher: ClaudeCodexEnricher;
  private readonly feishuMonitor: FeishuAgentMonitor | null;
  private readonly webhooks: WebhookDispatcher;
  private readonly logger?: MonitorEngineOptions['logger'];

  private readonly hostCaches = new Map<string, HostPollCache>();
  private readonly paneRuntime = new Map<string, PaneRuntimeState>();
  private readonly paneByKey = new Map<string, PaneInfo>();
  private readonly inFlightHosts = new Map<string, Promise<void>>();
  private readonly subscribedPanes = new Set<string>();
  private readonly zoomChains = new Map<string, Promise<unknown>>();
  private zoomMutationSeq = 0;
  private readonly recentWindowZoomMutations = new Map<
    string,
    { paneKey: string; zoomed: boolean; seq: number }
  >();
  private readonly recentPaneResizeMutations = new Map<
    string,
    { width: number; height: number; seq: number }
  >();
  private readonly hostBackoff = new Map<string, { failures: number; nextRetryAt: number }>();
  private readonly agyVariantCache = new AgyVariantCache();
  private readonly switchingAgyPanes = new Set<string>();
  private readonly suppressedAlertPanes = new Map<string, number>();
  private readonly pendingSwitchRefreshTimers = new Set<NodeJS.Timeout>();
  private readonly agySwitchTimings?: AgySwitchTimings;
  private readonly throttleDefaultExternalScanners: boolean;
  private cachedKittyScan: {
    at: number;
    windows: KittyRawWindow[];
    managedPids: Set<number>;
    activeSocketKittyPids: Set<number>;
  } | null = null;
  private cachedStandaloneScan: {
    at: number;
    sessions: StandaloneAgentSession[];
  } | null = null;
  private cachedAntigravityAppScan: {
    at: number;
    sessions: AntigravityAppSession[];
  } | null = null;

  private settings: AppSettings;
  private snapshot: MonitorSnapshot;
  private pollTimer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(options: MonitorEngineOptions) {
    super();
    this.db = options.db;
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
    this.sshControlDir = path.join(os.tmpdir(), `am-ssh-${uid}`);
    const hasCustomLocalDriver = options.localDriver !== undefined;
    this.throttleDefaultExternalScanners =
      !hasCustomLocalDriver &&
      options.kittyDriver === undefined &&
      options.standaloneMonitor === undefined &&
      options.antigravityAppMonitor === undefined;
    this.localDriver = options.localDriver ?? new LocalTmuxDriver();
    this.kittyDriver =
      options.kittyDriver !== undefined
        ? options.kittyDriver
        : hasCustomLocalDriver
          ? null
          : new LocalKittyDriver();
    this.standaloneMonitor =
      options.standaloneMonitor !== undefined
        ? options.standaloneMonitor
        : hasCustomLocalDriver
          ? null
          : new StandaloneAgentMonitor();
    this.antigravityAppMonitor =
      options.antigravityAppMonitor !== undefined
        ? options.antigravityAppMonitor
        : hasCustomLocalDriver
          ? null
          : new AntigravityAppMonitor();
    this.agyEnricher = options.agyEnricher ?? new AgyEnricher();
    this.claudeCodexEnricher = options.claudeCodexEnricher ?? new ClaudeCodexEnricher();
    this.feishuMonitor =
      options.feishuMonitor !== undefined
        ? options.feishuMonitor
        : new FeishuAgentMonitor({
            onActivity: () => {
              setTimeout(() => {
                void this.pollHost('local');
              }, 120);
            },
          });
    this.agySwitchTimings = options.agySwitchTimings;
    this.logger = options.logger;

    this.settings = this.db.getSettings();
    this.webhooks = new WebhookDispatcher(
      () => this.settings,
      (errMsg) => this.logger?.warn(errMsg)
    );

    this.initHostsFromDb();
    this.snapshot = this.rebuildSnapshot();
  }

  private createLocalHostInfo(): HostInfo {
    const driverStatus = this.localDriver.getStatus();
    return {
      id: 'local',
      name: '本机',
      type: 'local',
      enabled: true,
      isLocal: true,
      order: 0,
      connectionState: driverStatus.connectionState,
      lastSeenAt: driverStatus.lastSeenAt,
      latencyMs: driverStatus.latencyMs,
      errorMessage: driverStatus.errorMessage,
      stats: { totalPanes: 0, agentPanes: 0, needsAttention: 0, unreadCompleted: 0, running: 0 },
    };
  }

  private createRemoteHostInfo(stored: StoredHost, driver?: SshTmuxDriver): HostInfo {
    const status = driver?.getStatus() ?? {
      connectionState: stored.enabled ? 'disconnected' : 'disconnected',
      latencyMs: null,
      lastSeenAt: null,
      errorMessage: null,
    };
    return {
      id: stored.id,
      name: stored.name,
      type: 'ssh',
      sshHost: stored.sshHost,
      sshPort: stored.sshPort,
      sshUser: stored.sshUser,
      enabled: stored.enabled,
      isLocal: false,
      order: stored.order,
      connectionState: stored.enabled ? status.connectionState : 'disconnected',
      lastSeenAt: status.lastSeenAt,
      latencyMs: status.latencyMs,
      errorMessage: stored.enabled ? status.errorMessage : null,
      stats: { totalPanes: 0, agentPanes: 0, needsAttention: 0, unreadCompleted: 0, running: 0 },
    };
  }

  private initHostsFromDb(): void {
    this.hostCaches.set('local', {
      hostInfo: this.createLocalHostInfo(),
      panes: [],
      rawSessionAttached: new Map(),
      rawWindowActive: new Map(),
      hydrated: false,
    });

    for (const stored of this.db.listRemoteHosts()) {
      const driver = new SshTmuxDriver({
        hostId: stored.id,
        sshHost: stored.sshHost,
        sshPort: stored.sshPort,
        sshUser: stored.sshUser,
        controlDir: this.sshControlDir,
      });
      this.sshDrivers.set(stored.id, driver);
      this.hostCaches.set(stored.id, {
        hostInfo: this.createRemoteHostInfo(stored, driver),
        panes: [],
        rawSessionAttached: new Map(),
        rawWindowActive: new Map(),
        hydrated: false,
      });
    }
  }

  public start(): void {
    if (this.running) return;
    this.running = true;
    void this.pollTick();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    for (const timer of this.pendingSwitchRefreshTimers) {
      clearTimeout(timer);
    }
    this.pendingSwitchRefreshTimers.clear();
    this.agyEnricher.close();
    this.feishuMonitor?.close();
    this.standaloneMonitor?.close?.();
    this.antigravityAppMonitor?.close?.();
    await this.kittyDriver?.dispose?.();
    await this.localDriver.dispose();
    await Promise.all(Array.from(this.sshDrivers.values()).map((d) => d.dispose()));
  }

  private scheduleNextPoll(): void {
    if (!this.running) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      void this.pollTick();
    }, this.settings.pollIntervalMs);
  }

  private async pollTick(): Promise<void> {
    if (!this.running) return;
    try {
      await this.pollAllEnabledHosts();
    } catch (err) {
      this.logger?.error(`Poll tick error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.scheduleNextPoll();
    }
  }

  /**
   * Polls local host first (never blocked by SSH) and fires remote SSH hosts in parallel
   * (with a gentle stagger during background ticks so 4 hosts never burst simultaneous
   * `fork()`/`uv_spawn()` calls in the exact same millisecond).
   */
  public async pollAllEnabledHosts(): Promise<void> {
    const now = Date.now();
    const tasks: Array<Promise<void>> = [this.pollHost('local')];

    const staggerStepMs = this.running && this.throttleDefaultExternalScanners ? 220 : 0;
    let remoteIdx = 0;
    for (const stored of this.db.listRemoteHosts()) {
      if (!stored.enabled) continue;
      const backoff = this.hostBackoff.get(stored.id);
      if (backoff && now < backoff.nextRetryAt) continue;
      const staggerMs = staggerStepMs > 0 ? ++remoteIdx * staggerStepMs : 0;
      tasks.push(
        staggerMs > 0
          ? delay(staggerMs).then(() => (this.running ? this.pollHost(stored.id) : undefined))
          : this.pollHost(stored.id)
      );
    }

    await Promise.allSettled(tasks);
  }

  public async pollHost(hostId: string): Promise<void> {
    if (this.inFlightHosts.has(hostId)) return;
    const cache = this.hostCaches.get(hostId);
    const driver = this.getDriver(hostId);
    if (!cache || !driver) return;

    const task = this.executePollHost(hostId, cache, driver);
    this.inFlightHosts.set(hostId, task);
    try {
      await task;
    } finally {
      if (this.inFlightHosts.get(hostId) === task) {
        this.inFlightHosts.delete(hostId);
      }
    }
  }

  private async refreshHostNow(hostId: string): Promise<void> {
    const existing = this.inFlightHosts.get(hostId);
    if (existing) {
      await existing.catch(() => {});
    }
    await this.pollHost(hostId);
  }

  private async executePollHost(
    hostId: string,
    cache: HostPollCache,
    driver: HostDriver
  ): Promise<void> {
    const prevConnectionState = cache.hostInfo.connectionState;
    const pollZoomSeq = ++this.zoomMutationSeq;

    try {
      const rawPanes = (await driver.listPanes()).filter(
        (raw) => !raw.sessionName.startsWith('_am_pty_')
      );
      const now = Date.now();
      const persistedMap = this.db.getAllPaneStates();
      const isInitialPoll = !cache.hydrated;

      // Detect agent kind for every pane (async + staggered `/proc` cache on local host to avoid
      // blocking the event loop across 70+ panes every 1.5s)
      const detectedList = driver.isLocal
        ? await mapWithConcurrency(rawPanes, 12, async (raw) => ({
            raw,
            paneKey: makePaneKey(hostId, raw.paneId),
            detection: await detectAgentAsync(raw, true, { now }),
          }))
        : rawPanes.map((raw) => ({
            raw,
            paneKey: makePaneKey(hostId, raw.paneId),
            detection: detectAgent(raw, false),
          }));

      // Decide which panes to capture in background poll:
      // All agent panes, pinned panes, subscribed panes, and (on local host) panes with existing runtime activity
      const captureTargets = detectedList.filter(({ paneKey, detection }) => {
        const persisted = persistedMap.get(paneKey);
        const runtime = this.paneRuntime.get(paneKey);
        return (
          detection.isAgent ||
          persisted?.pinned === true ||
          runtime?.pinned === true ||
          this.subscribedPanes.has(paneKey)
        );
      });

      const captureMap = new Map<string, string>();
      if (!driver.isLocal && driver instanceof SshTmuxDriver && captureTargets.length > 0) {
        const batched = await driver.capturePanesBatch(
          captureTargets.map((item) => item.raw.paneId),
          160
        );
        if (batched) {
          for (const item of captureTargets) {
            const plain = batched.get(item.raw.paneId);
            if (plain !== undefined) {
              captureMap.set(item.paneKey, plain);
            }
          }
        } else {
          await mapWithConcurrency(captureTargets, 2, async (item) => {
            try {
              const cap = await driver.capturePane(item.raw.paneId, 160);
              captureMap.set(item.paneKey, cap.plain);
            } catch {
              // Pane may have closed mid-poll
            }
          });
        }
      } else if (driver.isLocal && driver instanceof LocalTmuxDriver && captureTargets.length > 0) {
        const batched = await driver.capturePanesBatch(
          captureTargets.map((item) => item.raw.paneId),
          160
        );
        if (batched) {
          for (const item of captureTargets) {
            const plain = batched.get(item.raw.paneId);
            if (plain !== undefined) {
              captureMap.set(item.paneKey, plain);
            }
          }
        } else {
          await mapWithConcurrency(captureTargets, 6, async (item) => {
            try {
              const cap = await driver.capturePane(item.raw.paneId, 160);
              captureMap.set(item.paneKey, cap.plain);
            } catch {
              // Pane may have closed mid-poll
            }
          });
        }
      } else {
        await mapWithConcurrency(captureTargets, 6, async (item) => {
          try {
            const cap = await driver.capturePane(item.raw.paneId, 160);
            captureMap.set(item.paneKey, cap.plain);
          } catch {
            // Pane may have closed mid-poll
          }
        });
      }

      const nextPanes: PaneInfo[] = [];
      const seenKeys = new Set<string>();
      const rawSessionAttached = new Map<string, boolean>();
      const rawWindowActive = new Map<string, boolean>();
      const pendingEvents: Array<{ event: PaneEventType; pane: PaneInfo; timestamp: number }> = [];
      const tmuxPids = new Set<number>();
      const claimedConversationIds = new Set<string>();
      for (const raw of rawPanes) {
        if (raw.pid > 0) tmuxPids.add(raw.pid);
      }

      const [remoteAgyResult, remoteCodexMap] =
        !driver.isLocal && driver instanceof SshTmuxDriver
          ? await Promise.all([
              driver.enrichRemoteAgy(
                detectedList
                  .filter(
                    (d) => isAgyAgentKind(d.detection.agentKind) && Boolean(d.detection.conversationId)
                  )
                  .map((d) => d.detection.conversationId as string),
                detectedList
                  .filter((d) => isAgyAgentKind(d.detection.agentKind) && d.raw.pid > 0)
                  .map((d) => d.raw.pid)
              ),
              driver.enrichRemoteCodex(
                detectedList
                  .filter((d) => d.detection.agentKind === 'codex')
                  .map((d) => ({
                    paneId: d.raw.paneId,
                    cwd: d.raw.currentPath,
                    title: d.raw.paneTitle,
                  }))
              ),
            ])
          : [null, null];

      if (driver.isLocal) {
        const localAgyConvIds: string[] = [];
        for (const { detection } of detectedList) {
          if (isAgyAgentKind(detection.agentKind) && detection.conversationId) {
            localAgyConvIds.push(detection.conversationId);
          }
        }
        if (localAgyConvIds.length > 0) {
          this.agyEnricher.prefetchSummaries(localAgyConvIds, now);
        }
      }

      const settledZoomWindowKeys = new Set<string>();
      const settledResizePaneKeys = new Set<string>();

      for (let i = 0; i < detectedList.length; i++) {
        if (i > 0 && i % 16 === 0) {
          await yieldToEventLoop();
        }
        const { raw, paneKey, detection } = detectedList[i];
        seenKeys.add(paneKey);
        rawSessionAttached.set(raw.sessionId, raw.sessionAttached);
        rawWindowActive.set(raw.windowId, raw.windowActive);

        const windowKey = `${hostId}::${raw.windowId}`;
        const zoomMut = this.recentWindowZoomMutations.get(windowKey);
        const resizeMut = this.recentPaneResizeMutations.get(paneKey);
        let effectiveRaw = raw;
        if (zoomMut) {
          if (pollZoomSeq < zoomMut.seq) {
            effectiveRaw = {
              ...effectiveRaw,
              windowZoomed: zoomMut.zoomed,
              active: zoomMut.zoomed ? paneKey === zoomMut.paneKey : effectiveRaw.active,
            };
          } else {
            settledZoomWindowKeys.add(windowKey);
          }
        }
        if (resizeMut) {
          if (pollZoomSeq < resizeMut.seq) {
            effectiveRaw = {
              ...effectiveRaw,
              width: resizeMut.width,
              height: resizeMut.height,
            };
          } else {
            settledResizePaneKeys.add(paneKey);
          }
        }

        const effectiveConversationId =
          (!driver.isLocal && remoteAgyResult
            ? remoteAgyResult.pidToConvId.get(effectiveRaw.pid) ?? null
            : null) ?? detection.conversationId;

        const remoteAgyVariant =
          !driver.isLocal && remoteAgyResult
            ? remoteAgyResult.pidToVariant.get(effectiveRaw.pid) ?? null
            : null;
        const effectiveAgyVariant =
          remoteAgyVariant ??
          (isAgyAgentKind(detection.agentKind)
            ? resolvePaneAgyVariant(detection.agentKind, detection.agyVariant)
            : null);
        const effectiveAgentKind = effectiveAgyVariant
          ? agyVariantToAgentKind(effectiveAgyVariant)
          : detection.agentKind;

        if (effectiveConversationId) {
          claimedConversationIds.add(effectiveConversationId.toLowerCase());
        }

        const native = driver.isLocal
          ? this.getNativeEnrichment(effectiveAgentKind, effectiveConversationId, effectiveRaw)
          : effectiveAgentKind === 'codex' && remoteCodexMap
            ? remoteCodexMap.get(effectiveRaw.paneId) ?? null
            : effectiveConversationId && remoteAgyResult
              ? remoteAgyResult.byConvId.get(effectiveConversationId) ?? null
              : null;

        const prevRuntime = this.paneRuntime.get(paneKey) ?? null;
        const persisted = persistedMap.get(paneKey) ?? null;

        const evaluated = evaluatePaneTransition({
          hostId,
          hostName: cache.hostInfo.name,
          raw: effectiveRaw,
          isAgent: detection.isAgent || effectiveAgyVariant !== null,
          agentKind: effectiveAgentKind,
          agyVariant: effectiveAgyVariant,
          conversationId: effectiveConversationId,
          plainCapture: captureMap.get(paneKey) ?? null,
          native,
          prev: prevRuntime,
          persisted,
          isInitialPoll,
          silenceThresholdMs: this.settings.silenceThresholdMs,
          now,
        });

        const finalPane =
          persisted?.archivedAt != null
            ? this.applyPaneArchiveState(evaluated.pane, persisted, now)
            : evaluated.pane;

        this.paneRuntime.set(paneKey, evaluated.runtime);
        this.paneByKey.set(paneKey, finalPane);
        nextPanes.push(finalPane);

        if (evaluated.shouldPersist) {
          this.db.upsertPaneState(paneKey, buildPersistedPanePatch(evaluated.runtime));
        }

        if (
          evaluated.emittedEvent &&
          !finalPane.archived &&
          !this.isPaneAlertSuppressed(paneKey, evaluated.emittedEvent, now)
        ) {
          pendingEvents.push({
            event: evaluated.emittedEvent,
            pane: finalPane,
            timestamp: now,
          });
        }
      }

      for (const windowKey of settledZoomWindowKeys) {
        const currentMut = this.recentWindowZoomMutations.get(windowKey);
        if (currentMut && pollZoomSeq >= currentMut.seq) {
          this.recentWindowZoomMutations.delete(windowKey);
        }
      }
      for (const paneKey of settledResizePaneKeys) {
        const currentMut = this.recentPaneResizeMutations.get(paneKey);
        if (currentMut && pollZoomSeq >= currentMut.seq) {
          this.recentPaneResizeMutations.delete(paneKey);
        }
      }

      // Append native Kitty remote-control windows under local host (`$kitty` virtual group),
      // running every window through the same agent detection, enricher, capture, and state machine pipeline.
      const managedKittyPids = new Set<number>();
      const activeSocketKittyPids = new Set<number>();

      if (driver.isLocal && this.kittyDriver) {
        await yieldToEventLoop();
        try {
          const hasActiveOrSubscribedKitty =
            this.cachedKittyScan?.windows.some((kw) => {
              const pk = makePaneKey(hostId, kw.paneId);
              const rt = this.paneRuntime.get(pk);
              return (
                this.subscribedPanes.has(pk) ||
                rt?.status === 'running' ||
                rt?.status === 'needs_attention'
              );
            }) ?? false;
          const kittyRefreshIntervalMs = hasActiveOrSubscribedKitty
            ? 0
            : LOCAL_KITTY_IDLE_POLL_MS;
          const canReuseKittyScan =
            this.throttleDefaultExternalScanners &&
            !isInitialPoll &&
            this.cachedKittyScan !== null &&
            now - this.cachedKittyScan.at < kittyRefreshIntervalMs;

          let kittyWindows: KittyRawWindow[];
          if (canReuseKittyScan) {
            kittyWindows = this.cachedKittyScan!.windows;
            for (const pid of this.cachedKittyScan!.managedPids) {
              if (pid > 0) managedKittyPids.add(pid);
            }
            for (const kpid of this.cachedKittyScan!.activeSocketKittyPids) {
              if (kpid > 0) activeSocketKittyPids.add(kpid);
            }
          } else {
            const monitoredSshTargets = new Set<string>();
            for (const h of this.db.listRemoteHosts()) {
              if (!h.enabled) continue;
              if (h.sshHost?.trim()) monitoredSshTargets.add(h.sshHost.trim().toLowerCase());
              if (h.name?.trim()) monitoredSshTargets.add(h.name.trim().toLowerCase());
              if (h.id?.trim()) monitoredSshTargets.add(h.id.trim().toLowerCase());
            }
            kittyWindows = await this.kittyDriver.listWindows({
              tmuxPids,
              monitoredSshTargets,
            });
            const freshManagedPids = new Set<number>();
            const freshActiveSocketPids = new Set<number>();
            for (const pid of this.kittyDriver.getManagedPids()) {
              if (pid > 0) {
                managedKittyPids.add(pid);
                freshManagedPids.add(pid);
              }
            }
            for (const kpid of this.kittyDriver.getActiveSocketKittyPids()) {
              if (kpid > 0) {
                activeSocketKittyPids.add(kpid);
                freshActiveSocketPids.add(kpid);
              }
            }
            this.cachedKittyScan = {
              at: now,
              windows: kittyWindows,
              managedPids: freshManagedPids,
              activeSocketKittyPids: freshActiveSocketPids,
            };
          }

          const kittyEntries = await mapWithConcurrency(kittyWindows, 8, async (kw) => {
            if (kw.kittyPid > 0) activeSocketKittyPids.add(kw.kittyPid);
            if (kw.pid > 0) managedKittyPids.add(kw.pid);
            if (kw.shellPid > 0) managedKittyPids.add(kw.shellPid);
            for (const fpid of kw.foregroundPids) {
              if (fpid > 0) managedKittyPids.add(fpid);
            }

            const raw: RawTmuxPane = {
              sessionId: KITTY_SESSION_ID,
              sessionName: KITTY_SESSION_NAME,
              sessionAttached: true,
              windowId: `@kitty:${kw.kittyPid}:${kw.tabId}`,
              windowIndex: kw.tabIndex,
              windowName: kw.tabTitle || `Tab ${kw.tabIndex}`,
              windowActive: kw.tabActive,
              paneId: kw.paneId,
              paneIndex: kw.paneIndex,
              width: kw.width,
              height: kw.height,
              windowPaneCount: kw.windowPaneCount,
              windowZoomed: false,
              active: kw.isActive,
              dead: false,
              currentCommand: kw.currentCommand,
              paneTitle: kw.paneTitle,
              currentPath: kw.currentPath,
              pid: kw.pid,
            };

            const paneKey = makePaneKey(hostId, kw.paneId);
            const detection = await detectAgentAsync(raw, true, { now });
            if (detection.conversationId) {
              claimedConversationIds.add(detection.conversationId.toLowerCase());
            }
            return { kw, raw, paneKey, detection };
          });

          const kittyCaptureTargets = kittyEntries.filter(({ paneKey, detection }) => {
            const persisted = persistedMap.get(paneKey);
            const runtime = this.paneRuntime.get(paneKey);
            return (
              detection.isAgent ||
              persisted?.pinned === true ||
              runtime?.pinned === true ||
              this.subscribedPanes.has(paneKey)
            );
          });

          const kittyCaptureMap = new Map<string, string>();
          await mapWithConcurrency(kittyCaptureTargets, 4, async (item) => {
            try {
              const cap = await this.kittyDriver!.captureWindow(item.kw.paneId, 160);
              kittyCaptureMap.set(item.paneKey, cap.plain);
            } catch {
              // Kitty window may have closed mid-poll
            }
          });

          if (kittyEntries.length > 0) {
            rawSessionAttached.set(KITTY_SESSION_ID, true);
          }

          for (const { kw, raw, paneKey, detection } of kittyEntries) {
            seenKeys.add(paneKey);
            rawWindowActive.set(raw.windowId, raw.windowActive);

            const native = this.getNativeEnrichment(
              detection.agentKind,
              detection.conversationId,
              raw
            );
            const prevRuntime = this.paneRuntime.get(paneKey) ?? null;
            const persisted = persistedMap.get(paneKey) ?? null;

            const evaluated = evaluatePaneTransition({
              hostId,
              hostName: cache.hostInfo.name,
              raw,
              isAgent: detection.isAgent,
              agentKind: detection.agentKind,
              agyVariant: detection.agyVariant,
              conversationId: detection.conversationId,
              plainCapture: kittyCaptureMap.get(paneKey) ?? null,
              native,
              prev: prevRuntime,
              persisted,
              isInitialPoll,
              silenceThresholdMs: this.settings.silenceThresholdMs,
              now,
            });

            const enrichedPane: PaneInfo = {
              ...evaluated.pane,
              target: `kitty:${kw.tabIndex}.${kw.paneIndex}`,
              sourceKind: 'kitty',
              kittyMeta: kw.kittyMeta,
            };

            this.paneRuntime.set(paneKey, evaluated.runtime);
            this.paneByKey.set(paneKey, enrichedPane);
            nextPanes.push(enrichedPane);

            if (evaluated.shouldPersist) {
              this.db.upsertPaneState(paneKey, buildPersistedPanePatch(evaluated.runtime));
            }

            if (evaluated.emittedEvent) {
              pendingEvents.push({
                event: evaluated.emittedEvent,
                pane: enrichedPane,
                timestamp: now,
              });
            }
          }
        } catch (err) {
          this.logger?.warn(
            `Kitty driver poll failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      // Append virtual headless `feishu-agent` sessions under local host (`feishu-agent` group),
      // sorted strictly by most recent completion time descending (with live running/approval turns on top).
      const feishuPids = new Set<number>();
      const feishuConversationIds = new Set<string>();

      if (driver.isLocal && this.feishuMonitor?.isAvailable()) {
        await this.feishuMonitor.refreshLocalBridgeState();
        const allFeishuSessions = this.feishuMonitor.listSessions({ includeAll: true });
        const feishuConvList: string[] = [];
        for (const fsess of allFeishuSessions) {
          if (fsess.runningPid > 0) feishuPids.add(fsess.runningPid);
          if (fsess.conversationId) {
            feishuConvList.push(fsess.conversationId);
            const lower = fsess.conversationId.toLowerCase();
            feishuConversationIds.add(lower);
            claimedConversationIds.add(lower);
          }
        }
        if (feishuConvList.length > 0) {
          this.agyEnricher.prefetchSummaries(feishuConvList, now);
        }

        const enrichedFeishu: Array<{
          fsess: (typeof allFeishuSessions)[number];
          paneKey: string;
          agy: ReturnType<AgyEnricher['enrich']>;
          persisted: PersistedPaneState | null;
          isRunning: boolean;
          waitingForUser: boolean;
          sortTs: number;
        }> = [];
        for (let i = 0; i < allFeishuSessions.length; i++) {
          if (i > 0 && i % 16 === 0) {
            await yieldToEventLoop();
          }
          const fsess = allFeishuSessions[i];
          const paneKey = makePaneKey(hostId, fsess.paneId);
          const agy = fsess.conversationId ? this.agyEnricher.enrich(fsess.conversationId, now) : null;
          const persisted = persistedMap.get(paneKey) ?? null;
          const isRunning = fsess.isRunning || Boolean(agy?.isRunning);
          const waitingForUser = fsess.isWaitingApproval || Boolean(agy?.waitingForUser);
          const sortTs = computeFeishuSessionSortTimestamp({
            lastCompletedAt: persisted?.lastCompletedAt,
            latestReplyAt: agy?.latestReply?.capturedAt,
            agyLastModifiedAt: agy?.lastModifiedMs,
            dbUpdatedAt: fsess.updatedAtMs,
            isRunning,
            isWaitingApproval: waitingForUser,
            now,
          });
          enrichedFeishu.push({ fsess, paneKey, agy, persisted, isRunning, waitingForUser, sortTs });
        }

        enrichedFeishu.sort((a, b) => {
          if (b.sortTs !== a.sortTs) return b.sortTs - a.sortTs;
          if (b.fsess.updatedAtMs !== a.fsess.updatedAtMs) {
            return b.fsess.updatedAtMs - a.fsess.updatedAtMs;
          }
          return a.fsess.chatId.localeCompare(b.fsess.chatId);
        });

        const evaluatedFeishu: Array<{
          fsess: (typeof allFeishuSessions)[number];
          paneKey: string;
          evaluated: ReturnType<typeof evaluatePaneTransition>;
          pane: PaneInfo;
          shouldClearPersistedArchive: boolean;
        }> = [];
        let archivedKept = 0;

        for (const { fsess, paneKey, agy, persisted, isRunning, waitingForUser } of enrichedFeishu) {
          const raw: RawTmuxPane = {
            sessionId: FEISHU_SESSION_ID,
            sessionName: FEISHU_SESSION_NAME,
            sessionAttached: true,
            windowId: FEISHU_WINDOW_ID,
            windowIndex: 1,
            windowName: FEISHU_WINDOW_NAME,
            windowActive: false,
            paneId: fsess.paneId,
            paneIndex: evaluatedFeishu.length + 1,
            width: 120,
            height: 40,
            windowPaneCount: 1,
            windowZoomed: false,
            active: false,
            dead: false,
            currentCommand: fsess.agentKind,
            paneTitle: fsess.meta.threadId
              ? `飞书话题 · ${fsess.workspaceName}`
              : `飞书会话 · ${fsess.workspaceName}`,
            currentPath: fsess.workspacePath,
            pid: fsess.runningPid,
          };

          const effectiveGoal = fsess.feishuGoalProgress ?? agy?.goalProgress ?? null;
          const isMonitoring =
            !isRunning && (Boolean(fsess.feishuGoalProgress?.active) || Boolean(agy?.isMonitoring));
          const promptHint = fsess.approvalSummary ?? agy?.promptHint ?? null;

          const native: NativeEnrichmentSignal = {
            conversationTitle: resolveFeishuDisplayTitle({
              topicTitle: fsess.topicTitle,
              firstPrompt: fsess.firstPrompt,
              rawTitle: agy?.title,
              latestPrompt: agy?.latestPrompt,
              goalTitle: effectiveGoal?.goalTitle,
              workspaceName: fsess.workspaceName,
              hasThread: Boolean(fsess.meta.threadId),
            }),
            status: isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : (agy?.status ?? 'CASCADE_RUN_STATUS_IDLE'),
            stepCount: agy?.stepCount ?? 0,
            isRunning,
            isMonitoring,
            waitingForUser,
            promptHint,
            latestReply: agy?.latestReply ?? null,
            latestPrompt: agy?.latestPrompt ?? null,
            hasReplyForLatestPrompt: isRunning
              ? false
              : (agy?.hasReplyForLatestPrompt ?? Boolean(agy?.latestReply)),
            dispatchedWorkInCurrentTurn: agy?.dispatchedWorkInCurrentTurn ?? false,
            currentProgress: fsess.isWaitingApproval
              ? fsess.approvalSummary
              : isRunning
                ? (agy?.currentProgress ?? '飞书 Agent 正在处理中...')
                : (fsess.feishuGoalProgress?.phaseLabel ?? agy?.currentProgress ?? null),
            goalProgress: effectiveGoal,
            lastModifiedMs:
              Math.max(agy?.latestReply?.capturedAt ?? 0, agy?.lastModifiedMs ?? 0, fsess.updatedAtMs) ||
              fsess.updatedAtMs,
            lastPromptAtMs: agy?.lastPromptAtMs ?? null,
            source: 'native',
          };

          const prevRuntime = this.paneRuntime.get(paneKey) ?? null;

          const evaluated = evaluatePaneTransition({
            hostId,
            hostName: cache.hostInfo.name,
            raw,
            isAgent: true,
            agentKind: fsess.agentKind,
            agyVariant: fsess.agyVariant,
            conversationId: fsess.conversationId,
            plainCapture: null,
            native,
            prev: prevRuntime,
            persisted,
            isInitialPoll,
            silenceThresholdMs: this.settings.silenceThresholdMs,
            now,
          });

          const archiveEval = evaluateConversationArchive({
            sourceKind: 'feishu',
            status: evaluated.pane.status,
            goalProgress: evaluated.pane.goalProgress,
            pinned: evaluated.pane.pinned,
            lastCompletedAt: evaluated.pane.lastCompletedAt,
            lastPromptAt: evaluated.pane.lastPromptAt,
            lastActivityAt: evaluated.pane.lastActivityAt,
            latestReplyCapturedAt: evaluated.pane.latestReply?.capturedAt ?? null,
            persistedArchivedAt: persisted?.archivedAt ?? null,
            persistedUnarchivedAt: persisted?.unarchivedAt ?? null,
            retentionDays: this.settings.conversationRetentionDays,
            now,
          });

          if (archiveEval.archived) {
            if (archivedKept >= MAX_ARCHIVED_PERSISTENT_PER_SOURCE) {
              continue;
            }
            archivedKept += 1;
          }

          const enrichedPane: PaneInfo = {
            ...evaluated.pane,
            sourceKind: 'feishu',
            feishuMeta: fsess.meta,
            ...(archiveEval.archived
              ? {
                  archived: true,
                  archiveReason: archiveEval.archiveReason,
                  archivedAt: archiveEval.archivedAt,
                }
              : {}),
          };

          evaluatedFeishu.push({
            fsess,
            paneKey,
            evaluated,
            pane: enrichedPane,
            shouldClearPersistedArchive: archiveEval.shouldClearPersistedArchive,
          });
        }

        if (evaluatedFeishu.length > 0) {
          rawSessionAttached.set(FEISHU_SESSION_ID, true);
          rawWindowActive.set(FEISHU_WINDOW_ID, false);
        }

        evaluatedFeishu.forEach(
          ({ fsess, paneKey, evaluated, pane, shouldClearPersistedArchive }, idx) => {
            seenKeys.add(paneKey);
            const finalPane: PaneInfo = {
              ...pane,
              paneIndex: idx + 1,
              windowPaneCount: evaluatedFeishu.length,
              target: `feishu:${fsess.workspaceName}#${idx + 1}`,
            };

            this.paneRuntime.set(paneKey, evaluated.runtime);
            this.paneByKey.set(paneKey, finalPane);
            nextPanes.push(finalPane);

            if (evaluated.shouldPersist) {
              this.db.upsertPaneState(paneKey, buildPersistedPanePatch(evaluated.runtime));
            }
            if (shouldClearPersistedArchive) {
              this.db.clearPaneArchivedOnWake(paneKey, now);
            }

            if (evaluated.emittedEvent && !finalPane.archived) {
              pendingEvents.push({
                event: evaluated.emittedEvent,
                pane: finalPane,
                timestamp: now,
              });
            }
          }
        );
      }

      // Append standalone non-tmux / non-managed-Kitty terminal agents under BOTH local host
      // (via local `/proc` StandaloneAgentMonitor) AND remote SSH hosts (via ControlMaster
      // remote `/proc` discovery for bare SSH bash/zsh, VS Code Remote SSH, GNU Screen, etc.),
      // deduplicated strictly against tmux, managed Kitty, and feishu-agent processes & conversations.
      const shouldScanLocalStandalone = driver.isLocal && Boolean(this.standaloneMonitor);
      const shouldScanRemoteStandalone = !driver.isLocal && driver instanceof SshTmuxDriver;

      if (shouldScanLocalStandalone || shouldScanRemoteStandalone) {
        if (shouldScanLocalStandalone) {
          await yieldToEventLoop();
        }
        try {
          let standaloneSessions: StandaloneAgentSession[];
          if (shouldScanLocalStandalone) {
            const standalonePollIntervalMs =
              this.cachedStandaloneScan && this.cachedStandaloneScan.sessions.length > 0
                ? LOCAL_STANDALONE_ACTIVE_POLL_MS
                : LOCAL_STANDALONE_EMPTY_POLL_MS;
            const canReuseStandalone =
              this.throttleDefaultExternalScanners &&
              !isInitialPoll &&
              this.cachedStandaloneScan !== null &&
              now - this.cachedStandaloneScan.at < standalonePollIntervalMs;
            if (canReuseStandalone) {
              standaloneSessions = this.cachedStandaloneScan!.sessions;
            } else {
              const excludeCtx: StandaloneExcludeContext = {
                tmuxPids,
                managedKittyPids,
                managedKittySocketPids: activeSocketKittyPids,
                feishuPids,
                feishuConversationIds,
                claimedConversationIds,
              };
              standaloneSessions = this.standaloneMonitor!.listAgentsAsync
                ? await this.standaloneMonitor!.listAgentsAsync(excludeCtx, this.agyEnricher)
                : await Promise.resolve(
                    this.standaloneMonitor!.listAgents(excludeCtx, this.agyEnricher)
                  );
              this.cachedStandaloneScan = { at: now, sessions: standaloneSessions };
            }
          } else {
            standaloneSessions = await (driver as SshTmuxDriver).listRemoteStandaloneAgents({
              tmuxPids,
              claimedConversationIds,
            });
          }

          const groupedByApp = new Map<string, StandaloneAgentSession[]>();
          for (const sess of standaloneSessions) {
            const appKey = sess.meta.terminalApp || 'terminal';
            let list = groupedByApp.get(appKey);
            if (!list) {
              list = [];
              groupedByApp.set(appKey, list);
            }
            list.push(sess);
          }

          const sortedApps = Array.from(groupedByApp.keys()).sort((a, b) => a.localeCompare(b));
          if (sortedApps.length > 0) {
            rawSessionAttached.set(STANDALONE_SESSION_ID, true);
          }

          sortedApps.forEach((appKey, appIdx) => {
            const appSessions = groupedByApp.get(appKey)!;
            appSessions.sort((a, b) => {
              const aStart = a.meta.startedAt ?? Number.MAX_SAFE_INTEGER;
              const bStart = b.meta.startedAt ?? Number.MAX_SAFE_INTEGER;
              if (aStart !== bStart) return aStart - bStart;
              return a.pid - b.pid;
            });

            const windowId = `@standalone:${appKey}`;
            const windowIndex = appIdx + 1;
            rawWindowActive.set(windowId, false);

            appSessions.forEach((sess, paneIdx) => {
              const paneKey = makePaneKey(hostId, sess.paneId);
              seenKeys.add(paneKey);
              if (sess.conversationId) {
                claimedConversationIds.add(sess.conversationId.toLowerCase());
              }

              const raw: RawTmuxPane = {
                sessionId: STANDALONE_SESSION_ID,
                sessionName: STANDALONE_SESSION_NAME,
                sessionAttached: true,
                windowId,
                windowIndex,
                windowName: appKey,
                windowActive: false,
                paneId: sess.paneId,
                paneIndex: paneIdx + 1,
                width: 120,
                height: 40,
                windowPaneCount: appSessions.length,
                windowZoomed: false,
                active: false,
                dead: false,
                currentCommand: sess.currentCommand,
                paneTitle: sess.sessionTitle || `${sess.meta.terminalLabel} · ${sess.agentKind}`,
                currentPath: sess.cwd,
                pid: sess.pid,
              };

              const localStandaloneAgy =
                driver.isLocal &&
                isAgyAgentKind(sess.agentKind) &&
                sess.conversationId
                  ? this.agyEnricher.enrich(sess.conversationId, now)
                  : null;
              const native: NativeEnrichmentSignal = {
                conversationTitle: sess.sessionTitle,
                status: sess.isRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
                stepCount: sess.stepCount,
                isRunning: sess.isRunning,
                isMonitoring: sess.isMonitoring,
                waitingForUser: sess.waitingForUser,
                promptHint: sess.promptHint,
                latestReply: sess.latestReply,
                latestPrompt: sess.latestPrompt,
                hasReplyForLatestPrompt: sess.isRunning ? false : sess.hasReplyForLatestPrompt,
                dispatchedWorkInCurrentTurn: localStandaloneAgy
                  ? (localStandaloneAgy.dispatchedWorkInCurrentTurn ?? false)
                  : sess.dispatchedWorkInCurrentTurn,
                swarmConcluded: localStandaloneAgy
                  ? Boolean(localStandaloneAgy.swarmConcluded)
                  : sess.swarmConcluded,
                currentProgress: sess.currentProgress,
                goalProgress: sess.goalProgress,
                lastModifiedMs:
                  Math.max(
                    sess.latestReply?.capturedAt ?? 0,
                    sess.lastModifiedMs ?? 0,
                    sess.meta.startedAt ?? 0
                  ) || sess.lastModifiedMs,
                lastPromptAtMs: sess.lastPromptAtMs ?? null,
                source: 'native',
              };

              const prevRuntime = this.paneRuntime.get(paneKey) ?? null;
              const persisted = persistedMap.get(paneKey) ?? null;

              const evaluated = evaluatePaneTransition({
                hostId,
                hostName: cache.hostInfo.name,
                raw,
                isAgent: true,
                agentKind: sess.agentKind,
                agyVariant: sess.agyVariant,
                conversationId: sess.conversationId,
                plainCapture: null,
                native,
                prev: prevRuntime,
                persisted,
                isInitialPoll,
                silenceThresholdMs: this.settings.silenceThresholdMs,
                now,
              });

              const enrichedPane: PaneInfo = {
                ...evaluated.pane,
                target: `standalone:${appKey}#${paneIdx + 1}`,
                sourceKind: 'standalone',
                standaloneMeta: sess.meta,
              };

              this.paneRuntime.set(paneKey, evaluated.runtime);
              this.paneByKey.set(paneKey, enrichedPane);
              nextPanes.push(enrichedPane);

              if (evaluated.shouldPersist) {
                this.db.upsertPaneState(paneKey, buildPersistedPanePatch(evaluated.runtime));
              }

              if (evaluated.emittedEvent) {
                pendingEvents.push({
                  event: evaluated.emittedEvent,
                  pane: enrichedPane,
                  timestamp: now,
                });
              }
            });
          });
        } catch (err) {
          this.logger?.warn(
            `Standalone agent monitor poll failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      // Append native Antigravity desktop App conversations under local host (`$antigravity-app` virtual group),
      // strictly read-only, deduplicated against all claimed live conversations, grouped by project/workspace,
      // and evaluated through the unified persistent conversation archive lifecycle.
      if (driver.isLocal && this.antigravityAppMonitor?.isAvailable()) {
        await yieldToEventLoop();
        try {
          const hasActiveAppSession =
            this.cachedAntigravityAppScan?.sessions.some(
              (s) => s.isRunning || s.waitingForUser || s.isOpenInApp
            ) ?? false;
          const appPollIntervalMs = hasActiveAppSession
            ? LOCAL_ANTIGRAVITY_APP_ACTIVE_POLL_MS
            : LOCAL_ANTIGRAVITY_APP_IDLE_POLL_MS;
          const canReuseAppScan =
            this.throttleDefaultExternalScanners &&
            !isInitialPoll &&
            this.cachedAntigravityAppScan !== null &&
            now - this.cachedAntigravityAppScan.at < appPollIntervalMs;

          let appSessions: AntigravityAppSession[];
          if (canReuseAppScan) {
            appSessions = this.cachedAntigravityAppScan!.sessions.filter(
              (s) => !claimedConversationIds.has(s.conversationId.toLowerCase())
            );
          } else {
            appSessions = this.antigravityAppMonitor.listSessionsAsync
              ? await this.antigravityAppMonitor.listSessionsAsync(claimedConversationIds)
              : this.antigravityAppMonitor.listSessions(claimedConversationIds);
            this.cachedAntigravityAppScan = { at: now, sessions: appSessions };
          }
          const keptAppEntries: Array<{
            sess: AntigravityAppSession;
            paneKey: string;
            groupName: string;
            evaluated: ReturnType<typeof evaluatePaneTransition>;
            pane: PaneInfo;
            shouldClearPersistedArchive: boolean;
            sortTs: number;
          }> = [];
          let archivedKept = 0;

          for (const sess of appSessions) {
            const paneKey = makePaneKey(hostId, sess.paneId);
            const trimmedWorkspace =
              sess.workspacePath && sess.workspacePath !== '[]'
                ? sess.workspacePath.replace(/\/+$/, '')
                : '';
            const workspaceBase = trimmedWorkspace ? path.basename(trimmedWorkspace) : '';
            const rawProject =
              sess.projectName && sess.projectName.trim() && sess.projectName.trim() !== '[]'
                ? sess.projectName.trim()
                : '';
            const normalizedProject =
              rawProject && rawProject.includes('/')
                ? path.basename(rawProject.replace(/\/+$/, ''))
                : rawProject;
            const rawGroup =
              sess.groupName && sess.groupName.trim() && sess.groupName.trim() !== '[]'
                ? sess.groupName.trim()
                : '';
            const groupName = normalizedProject || workspaceBase || rawGroup || 'default';
            const windowId = `@agyapp:${groupName}`;

            const raw: RawTmuxPane = {
              sessionId: ANTIGRAVITY_APP_SESSION_ID,
              sessionName: ANTIGRAVITY_APP_SESSION_NAME,
              sessionAttached: sess.isAppRunning,
              windowId,
              windowIndex: 1,
              windowName: groupName,
              windowActive: sess.isOpenInApp,
              paneId: sess.paneId,
              paneIndex: 1,
              width: 120,
              height: 40,
              windowPaneCount: 1,
              windowZoomed: false,
              active: sess.isOpenInApp,
              dead: false,
              currentCommand: 'antigravity-app',
              paneTitle: sess.title || `Antigravity App · ${groupName}`,
              currentPath: sess.workspacePath,
              pid: sess.languageServerPid,
            };

            const native: NativeEnrichmentSignal = {
              conversationTitle: sess.title,
              status: sess.isRunning
                ? 'CASCADE_RUN_STATUS_RUNNING'
                : (sess.status || 'CASCADE_RUN_STATUS_IDLE'),
              stepCount: sess.stepCount,
              isRunning: sess.isRunning,
              isMonitoring: sess.isMonitoring,
              waitingForUser: sess.waitingForUser,
              promptHint: sess.promptHint,
              latestReply: sess.latestReply,
              latestPrompt: sess.latestPrompt,
              hasReplyForLatestPrompt: sess.isRunning ? false : sess.hasReplyForLatestPrompt,
              currentProgress: sess.currentProgress,
              goalProgress: sess.goalProgress,
              lastModifiedMs:
                Math.max(
                  sess.latestReply?.capturedAt ?? 0,
                  sess.lastModifiedMs ?? 0,
                  sess.lastUserInputMs ?? 0
                ) || sess.lastModifiedMs,
              lastPromptAtMs: sess.lastPromptAtMs ?? sess.lastUserInputMs ?? null,
              source: 'native',
            };

            const prevRuntime = this.paneRuntime.get(paneKey) ?? null;
            const persisted = persistedMap.get(paneKey) ?? null;

            const evaluated = evaluatePaneTransition({
              hostId,
              hostName: cache.hostInfo.name,
              raw,
              isAgent: true,
              agentKind: sess.agentKind,
              conversationId: sess.conversationId,
              plainCapture: null,
              native,
              prev: prevRuntime,
              persisted,
              isInitialPoll,
              silenceThresholdMs: this.settings.silenceThresholdMs,
              now,
            });

            const archiveEval = evaluateConversationArchive({
              sourceKind: 'antigravity_app',
              status: evaluated.pane.status,
              goalProgress: evaluated.pane.goalProgress,
              pinned: evaluated.pane.pinned,
              lastCompletedAt: evaluated.pane.lastCompletedAt,
              lastPromptAt: evaluated.pane.lastPromptAt,
              lastActivityAt: evaluated.pane.lastActivityAt,
              latestReplyCapturedAt: evaluated.pane.latestReply?.capturedAt ?? null,
              persistedArchivedAt: persisted?.archivedAt ?? null,
              persistedUnarchivedAt: persisted?.unarchivedAt ?? null,
              isOpenInApp: sess.meta.isOpenInApp === true,
              isArchivedInApp: sess.meta.isArchivedInApp === true,
              retentionDays: this.settings.conversationRetentionDays,
              now,
            });

            if (archiveEval.archived) {
              if (archivedKept >= MAX_ARCHIVED_PERSISTENT_PER_SOURCE) {
                continue;
              }
              archivedKept += 1;
            }

            const enrichedPane: PaneInfo = {
              ...evaluated.pane,
              sourceKind: 'antigravity_app',
              antigravityAppMeta: sess.meta,
              ...(archiveEval.archived
                ? {
                    archived: true,
                    archiveReason: archiveEval.archiveReason,
                    archivedAt: archiveEval.archivedAt,
                  }
                : {}),
            };

            const sortTs = Math.max(
              enrichedPane.lastCompletedAt ?? 0,
              enrichedPane.latestReply?.capturedAt ?? 0,
              enrichedPane.lastActivityAt ?? 0,
              enrichedPane.lastPromptAt ?? 0,
              sess.lastModifiedMs ?? 0
            );

            keptAppEntries.push({
              sess,
              paneKey,
              groupName,
              evaluated,
              pane: enrichedPane,
              shouldClearPersistedArchive: archiveEval.shouldClearPersistedArchive,
              sortTs,
            });
          }

          const grouped = new Map<string, typeof keptAppEntries>();
          for (const entry of keptAppEntries) {
            let list = grouped.get(entry.groupName);
            if (!list) {
              list = [];
              grouped.set(entry.groupName, list);
            }
            list.push(entry);
          }

          const sortedGroups = Array.from(grouped.entries()).sort(([nameA, listA], [nameB, listB]) => {
            const liveA = listA.some(
              (e) =>
                !e.pane.archived &&
                (e.sess.isRunning || e.sess.waitingForUser || e.sess.isOpenInApp)
            );
            const liveB = listB.some(
              (e) =>
                !e.pane.archived &&
                (e.sess.isRunning || e.sess.waitingForUser || e.sess.isOpenInApp)
            );
            if (liveA !== liveB) return liveA ? -1 : 1;

            const activeA = listA.some((e) => !e.pane.archived);
            const activeB = listB.some((e) => !e.pane.archived);
            if (activeA !== activeB) return activeA ? -1 : 1;

            const maxTsA = Math.max(...listA.map((e) => e.sortTs), 0);
            const maxTsB = Math.max(...listB.map((e) => e.sortTs), 0);
            if (maxTsB !== maxTsA) return maxTsB - maxTsA;

            return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
          });

          if (sortedGroups.length > 0) {
            const anyAppRunning = keptAppEntries.some((e) => e.sess.isAppRunning);
            rawSessionAttached.set(ANTIGRAVITY_APP_SESSION_ID, anyAppRunning);
          }

          sortedGroups.forEach(([groupName, groupEntries], groupIdx) => {
            const windowId = `@agyapp:${groupName}`;
            const windowIndex = groupIdx + 1;
            const windowActive = groupEntries.some((e) => e.sess.isOpenInApp);
            rawWindowActive.set(windowId, windowActive);

            groupEntries.forEach((entry, paneIdx) => {
              seenKeys.add(entry.paneKey);
              const finalPane: PaneInfo = {
                ...entry.pane,
                windowId,
                windowIndex,
                windowName: groupName,
                paneIndex: paneIdx + 1,
                windowPaneCount: groupEntries.length,
                target: `agyapp:${groupName}#${paneIdx + 1}`,
              };

              this.paneRuntime.set(entry.paneKey, entry.evaluated.runtime);
              this.paneByKey.set(entry.paneKey, finalPane);
              nextPanes.push(finalPane);

              if (entry.evaluated.shouldPersist) {
                this.db.upsertPaneState(
                  entry.paneKey,
                  buildPersistedPanePatch(entry.evaluated.runtime)
                );
              }
              if (entry.shouldClearPersistedArchive) {
                this.db.clearPaneArchivedOnWake(entry.paneKey, now);
              }

              if (entry.evaluated.emittedEvent && !finalPane.archived) {
                pendingEvents.push({
                  event: entry.evaluated.emittedEvent,
                  pane: finalPane,
                  timestamp: now,
                });
              }
            });
          });
        } catch (err) {
          this.logger?.warn(
            `Antigravity App monitor poll failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }

      // Detect removed panes on this host
      for (const oldPane of cache.panes) {
        if (!seenKeys.has(oldPane.key)) {
          this.paneRuntime.delete(oldPane.key);
          this.paneByKey.delete(oldPane.key);
          if (!isInitialPoll && !this.isPaneAlertSuppressed(oldPane.key, 'removed', now)) {
            pendingEvents.push({ event: 'removed', pane: oldPane, timestamp: now });
          }
        }
      }

      this.hostBackoff.delete(hostId);
      const driverStatus = driver.getStatus();
      cache.hydrated = true;
      cache.panes = nextPanes;
      cache.rawSessionAttached = rawSessionAttached;
      cache.rawWindowActive = rawWindowActive;
      cache.hostInfo = {
        ...cache.hostInfo,
        connectionState: driverStatus.connectionState,
        latencyMs: driverStatus.latencyMs,
        lastSeenAt: driverStatus.lastSeenAt,
        errorMessage: driverStatus.errorMessage,
        stats: computeHostStats(nextPanes),
      };

      this.snapshot = this.rebuildSnapshot();
      this.emit('snapshot', this.snapshot);

      if (cache.hostInfo.connectionState !== prevConnectionState) {
        this.emit('host_status', cache.hostInfo);
      }

      for (const ev of pendingEvents) {
        this.emit('pane_event', ev);
        if (ev.event === 'needs_attention' || ev.event === 'completed') {
          this.webhooks.dispatchPaneEvent(ev.event, ev.pane);
        }
      }
    } catch {
      if (!driver.isLocal) {
        const prev = this.hostBackoff.get(hostId);
        const failures = (prev?.failures ?? 0) + 1;
        const delayMs = Math.min(30_000, 5_000 * 2 ** (failures - 1));
        this.hostBackoff.set(hostId, { failures, nextRetryAt: Date.now() + delayMs });
      }
      const driverStatus = driver.getStatus();
      cache.hostInfo = {
        ...cache.hostInfo,
        connectionState: driverStatus.connectionState,
        latencyMs: driverStatus.latencyMs,
        lastSeenAt: driverStatus.lastSeenAt,
        errorMessage: driverStatus.errorMessage,
        stats: computeHostStats(cache.panes),
      };
      this.snapshot = this.rebuildSnapshot();
      this.emit('snapshot', this.snapshot);
      if (cache.hostInfo.connectionState !== prevConnectionState) {
        this.emit('host_status', cache.hostInfo);
      }
    }
  }

  private isPaneAlertSuppressed(
    paneKey: string,
    event: PaneEventType,
    now: number
  ): boolean {
    if (event !== 'removed' && event !== 'completed') return false;
    const until = this.suppressedAlertPanes.get(paneKey);
    if (until === undefined) return false;
    if (now >= until) {
      this.suppressedAlertPanes.delete(paneKey);
      return false;
    }
    return true;
  }

  private getNativeEnrichment(
    agentKind: PaneInfo['agentKind'],
    conversationId: string | null,
    raw: RawTmuxPane
  ): NativeEnrichmentSignal | null {
    if (isAgyAgentKind(agentKind) && conversationId) {
      const agy = this.agyEnricher.enrich(conversationId);
      if (!agy) return null;
      return {
        conversationTitle: agy.title,
        status: agy.status,
        stepCount: agy.stepCount,
        isRunning: agy.isRunning,
        isMonitoring: agy.isMonitoring,
        waitingForUser: agy.waitingForUser,
        promptHint: agy.promptHint,
        latestReply: agy.latestReply,
        latestPrompt: agy.latestPrompt,
        hasReplyForLatestPrompt: agy.hasReplyForLatestPrompt,
        dispatchedWorkInCurrentTurn: agy.dispatchedWorkInCurrentTurn,
        swarmConcluded: agy.swarmConcluded,
        currentProgress: agy.currentProgress,
        goalProgress: agy.goalProgress,
        lastModifiedMs: agy.lastModifiedMs,
        lastPromptAtMs: agy.lastPromptAtMs,
        source: 'hybrid',
      };
    }

    if (agentKind === 'claude' && raw.currentPath) {
      const claude = this.claudeCodexEnricher.enrichClaude(raw.currentPath);
      if (!claude || (!claude.latestReply && !claude.latestPrompt && !claude.currentProgress)) {
        return null;
      }
      return {
        latestReply: claude.latestReply,
        latestPrompt: claude.latestPrompt,
        hasReplyForLatestPrompt: claude.hasReplyForLatestPrompt,
        currentProgress: claude.currentProgress,
        lastModifiedMs: claude.lastModifiedMs,
        lastPromptAtMs: claude.lastPromptAtMs,
        source: 'hybrid',
      };
    }

    if (agentKind === 'codex' && raw.currentPath) {
      const codex = this.claudeCodexEnricher.enrichCodex(raw.currentPath);
      if (!codex || (!codex.latestReply && !codex.latestPrompt && !codex.currentProgress)) {
        return null;
      }
      return {
        latestReply: codex.latestReply,
        latestPrompt: codex.latestPrompt,
        hasReplyForLatestPrompt: codex.hasReplyForLatestPrompt,
        currentProgress: codex.currentProgress,
        lastModifiedMs: codex.lastModifiedMs,
        lastPromptAtMs: codex.lastPromptAtMs,
        source: 'hybrid',
      };
    }

    return null;
  }

  private rebuildSnapshot(): MonitorSnapshot {
    const trees: HostTree[] = [];
    for (const cache of this.hostCaches.values()) {
      const sessions = buildSessionTrees(
        cache.panes,
        cache.rawSessionAttached,
        cache.rawWindowActive
      );
      trees.push({
        host: cache.hostInfo,
        sessions,
      });
    }
    return assembleSnapshot(trees, Date.now());
  }

  // ---- Subscription tracking (used by /ws/events) ----

  public addSubscribedPane(paneKey: string): void {
    this.subscribedPanes.add(paneKey);
  }

  public removeSubscribedPane(paneKey: string): void {
    this.subscribedPanes.delete(paneKey);
  }

  // ---- Read Queries ----

  public getSnapshot(): MonitorSnapshot {
    return this.snapshot;
  }

  public getPane(paneKey: string): PaneInfo | null {
    return this.paneByKey.get(paneKey) ?? null;
  }

  public getHost(hostId: string): HostInfo | null {
    return this.hostCaches.get(hostId)?.hostInfo ?? null;
  }

  public getDriver(hostId: string): HostDriver | null {
    if (hostId === 'local') return this.localDriver;
    return this.sshDrivers.get(hostId) ?? null;
  }

  public getKittyDriver(): KittyDriverLike | null {
    return this.kittyDriver;
  }

  public getPaneTermStreamDriver(paneKey: string): ResolvePaneTermStreamResult {
    const parsed = parsePaneKey(paneKey);
    if (!parsed) {
      return {
        ok: false,
        code: 4400,
        reason: 'Invalid paneKey',
        message: `Invalid paneKey: ${paneKey}`,
      };
    }

    if (parsed.hostId === 'local' && isKittyPaneId(parsed.paneId)) {
      const kitty = this.kittyDriver;
      if (!kitty) {
        return {
          ok: false,
          code: 4404,
          reason: 'Kitty driver unavailable',
          message: 'Kitty remote-control driver is unavailable',
        };
      }
      return {
        ok: true,
        driver: {
          isLocal: true,
          paneId: parsed.paneId,
          capturePaneFrame: (paneId, historyLines) => kitty.captureWindowFrame(paneId, historyLines),
          sendRawInput: (paneId, data) => kitty.sendRawInput(paneId, data),
          sendRawInputAndCapture: kitty.sendRawInputAndCapture
            ? (paneId, data, historyLines) => kitty.sendRawInputAndCapture!(paneId, data, historyLines)
            : undefined,
          pasteText: (paneId, text) => kitty.pasteText(paneId, text),
          pasteTextAndCapture: kitty.pasteTextAndCapture
            ? (paneId, text, historyLines) => kitty.pasteTextAndCapture!(paneId, text, historyLines)
            : undefined,
        },
      };
    }

    if (
      isStandalonePaneId(parsed.paneId) ||
      isAntigravityAppPaneId(parsed.paneId) ||
      (parsed.hostId === 'local' && isFeishuPaneId(parsed.paneId))
    ) {
      return {
        ok: false,
        code: 4400,
        reason: 'Unsupported pane source',
        message: `Single-pane terminal stream is unsupported for ${paneKey}`,
      };
    }

    const isPlainTmuxPane = /^%\d+$/.test(parsed.paneId);
    const isLocalScopedTmuxPane =
      parsed.hostId === 'local' && parseScopedTmuxPaneId(parsed.paneId) !== null;
    if (!isPlainTmuxPane && !isLocalScopedTmuxPane) {
      return {
        ok: false,
        code: 4400,
        reason: 'Invalid paneKey',
        message: `Invalid paneKey: ${paneKey}`,
      };
    }

    const driver = this.getDriver(parsed.hostId);
    if (!driver || !driver.capturePaneFrame || !driver.sendRawInput) {
      return {
        ok: false,
        code: 4404,
        reason: 'Host driver unavailable',
        message: `Single-pane stream unavailable for ${parsed.hostId}`,
      };
    }

    return {
      ok: true,
      driver: {
        isLocal: driver.isLocal,
        paneId: parsed.paneId,
        capturePaneFrame: (paneId, historyLines) => driver.capturePaneFrame!(paneId, historyLines),
        sendRawInput: (paneId, data) => driver.sendRawInput!(paneId, data),
        sendRawInputAndCapture: driver.sendRawInputAndCapture
          ? (paneId, data, historyLines) => driver.sendRawInputAndCapture!(paneId, data, historyLines)
          : undefined,
        pasteText: driver.pasteText ? (paneId, text) => driver.pasteText!(paneId, text) : undefined,
        pasteTextAndCapture: driver.pasteTextAndCapture
          ? (paneId, text, historyLines) => driver.pasteTextAndCapture!(paneId, text, historyLines)
          : undefined,
      },
    };
  }

  public getSshDriver(hostId: string): SshTmuxDriver | null {
    return this.sshDrivers.get(hostId) ?? null;
  }

  public getSshConfigCandidates(): SshConfigHost[] {
    const existing = this.db.listRemoteHosts().map((h) => ({ name: h.name, sshHost: h.sshHost }));
    return parseSshConfig(undefined, existing);
  }

  // ---- Pane Operations ----

  private isLocalKittyPane(hostId: string, paneId: string): boolean {
    return hostId === 'local' && isKittyPaneId(paneId);
  }

  private isStandalonePane(paneId: string): boolean {
    return isStandalonePaneId(paneId);
  }

  private isAntigravityAppPane(paneId: string): boolean {
    return isAntigravityAppPaneId(paneId);
  }

  public async capturePane(paneKey: string, lines = 300): Promise<PaneCaptureResponse> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed) throw new Error(`Invalid paneKey: ${paneKey}`);
    if (this.isStandalonePane(parsed.paneId)) {
      throw new Error('独立终端不支持终端截屏，请使用结构化对话记录接口');
    }
    if (this.isAntigravityAppPane(parsed.paneId)) {
      throw new Error('Antigravity App 对话不支持终端截屏，请使用结构化对话记录接口');
    }
    if (parsed.hostId === 'local' && isFeishuPaneId(parsed.paneId)) {
      throw new Error('飞书会话不支持终端截屏，请使用对话记录接口');
    }
    if (this.isLocalKittyPane(parsed.hostId, parsed.paneId)) {
      if (!this.kittyDriver) throw new Error('Kitty remote-control driver unavailable');
      const result = await this.kittyDriver.captureWindow(parsed.paneId, lines);
      const pane = this.paneByKey.get(paneKey);
      return {
        paneKey,
        ansi: result.ansi,
        plain: result.plain,
        width: pane?.width ?? 80,
        height: pane?.height ?? 24,
        capturedAt: Date.now(),
      };
    }

    const driver = this.getDriver(parsed.hostId);
    if (!driver) throw new Error(`Unknown host: ${parsed.hostId}`);

    const result = await driver.capturePane(parsed.paneId, lines);
    const pane = this.paneByKey.get(paneKey);
    return {
      paneKey,
      ansi: result.ansi,
      plain: result.plain,
      width: pane?.width ?? 80,
      height: pane?.height ?? 24,
      capturedAt: Date.now(),
    };
  }

  public async capturePaneFrame(paneKey: string, historyLines = 400): Promise<PaneFrameResult> {
    const resolved = this.getPaneTermStreamDriver(paneKey);
    if (!resolved.ok) {
      throw new Error(resolved.message);
    }
    return resolved.driver.capturePaneFrame(resolved.driver.paneId, historyLines);
  }

  public async sendText(paneKey: string, text: string, submit = true): Promise<void> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed) throw new Error(`Invalid paneKey: ${paneKey}`);
    if (this.isStandalonePane(parsed.paneId)) {
      throw new Error('独立终端仅支持只读监控，暂不支持直接发送输入');
    }
    if (this.isAntigravityAppPane(parsed.paneId)) {
      throw new Error('Antigravity App 对话仅支持只读监控，暂不支持直接发送输入');
    }
    if (parsed.hostId === 'local' && isFeishuPaneId(parsed.paneId)) {
      await this.sendFeishuMessage(paneKey, text);
      return;
    }
    if (this.isLocalKittyPane(parsed.hostId, parsed.paneId)) {
      if (!this.kittyDriver) throw new Error('Kitty remote-control driver unavailable');
      await this.kittyDriver.sendText(parsed.paneId, text, submit);
      if (this.paneByKey.has(paneKey)) {
        this.setPaneRead(paneKey, false);
      }
      setTimeout(() => {
        void this.pollHost('local');
      }, 250);
      return;
    }
    const driver = this.getDriver(parsed.hostId);
    if (!driver) throw new Error(`Unknown host: ${parsed.hostId}`);

    await driver.sendText(parsed.paneId, text, submit);
    // Mark pane read upon user interaction
    if (this.paneByKey.has(paneKey)) {
      this.setPaneRead(paneKey, false);
    }
    setTimeout(() => {
      void this.pollHost(parsed.hostId);
    }, 250);
  }

  public async sendRawInput(paneKey: string, data: string): Promise<void> {
    const resolved = this.getPaneTermStreamDriver(paneKey);
    if (!resolved.ok) {
      throw new Error(resolved.message);
    }
    await resolved.driver.sendRawInput(resolved.driver.paneId, data);
    if (this.paneByKey.has(paneKey)) {
      this.setPaneRead(paneKey, false);
    }
  }

  public async pasteText(paneKey: string, text: string): Promise<void> {
    const resolved = this.getPaneTermStreamDriver(paneKey);
    if (!resolved.ok) {
      throw new Error(resolved.message);
    }
    if (resolved.driver.pasteText) {
      await resolved.driver.pasteText(resolved.driver.paneId, text);
    } else {
      await resolved.driver.sendRawInput(resolved.driver.paneId, text);
    }
    if (this.paneByKey.has(paneKey)) {
      this.setPaneRead(paneKey, false);
    }
  }

  public async getStandaloneTranscript(
    paneKey: string,
    maxTurns = 40
  ): Promise<StandaloneTranscriptResponse> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed || !isStandalonePaneId(parsed.paneId)) {
      throw new Error(`Invalid standalone session paneKey: ${paneKey}`);
    }
    if (parsed.hostId === 'local') {
      if (!this.standaloneMonitor) {
        throw new Error('Standalone agent monitor unavailable');
      }
      return this.standaloneMonitor.readTranscript(paneKey, parsed.paneId, this.agyEnricher, maxTurns);
    }
    const sshDriver = this.sshDrivers.get(parsed.hostId);
    if (!sshDriver) {
      throw new Error(`Unknown remote host for standalone session: ${parsed.hostId}`);
    }
    return sshDriver.readRemoteStandaloneTranscript(
      paneKey,
      parsed.paneId,
      this.paneByKey.get(paneKey) ?? null,
      maxTurns
    );
  }

  public getAntigravityAppTranscript(
    paneKey: string,
    maxTurns = 40
  ): AntigravityAppTranscriptResponse {
    const parsed = parsePaneKey(paneKey);
    if (!parsed || parsed.hostId !== 'local') {
      throw new Error(`Invalid Antigravity App session paneKey: ${paneKey}`);
    }
    const parsedApp = parseAntigravityAppPaneId(parsed.paneId);
    if (!parsedApp) {
      throw new Error(`Invalid Antigravity App session paneKey: ${paneKey}`);
    }
    if (!this.antigravityAppMonitor) {
      throw new Error('Antigravity App monitor unavailable');
    }
    const transcript = this.antigravityAppMonitor.getTranscript(parsedApp.conversationId, {
      paneKey,
      maxTurns,
    });
    if (!transcript) {
      throw new Error(`Antigravity App conversation not found: ${paneKey}`);
    }
    return transcript;
  }

  public async getFeishuTranscript(
    paneKey: string,
    maxTurns = 40
  ): Promise<ConversationTranscriptResponse> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed || parsed.hostId !== 'local' || !isFeishuPaneId(parsed.paneId)) {
      throw new Error(`Invalid Feishu session paneKey: ${paneKey}`);
    }
    if (!this.feishuMonitor) {
      throw new Error('Feishu Agent monitor unavailable');
    }
    await this.feishuMonitor.refreshLocalBridgeState();
    return this.feishuMonitor.readTranscript(paneKey, parsed.paneId, this.agyEnricher, maxTurns);
  }

  public async updateFeishuSession(
    paneKey: string,
    patch: UpdateFeishuSessionRequest
  ): Promise<PaneInfo | null> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed || parsed.hostId !== 'local' || !isFeishuPaneId(parsed.paneId)) {
      throw new Error(`Invalid Feishu session paneKey: ${paneKey}`);
    }
    if (!this.feishuMonitor) {
      throw new Error('Feishu Agent monitor unavailable');
    }
    this.feishuMonitor.updateSession(parsed.paneId, patch);
    await this.pollHost('local');
    return this.paneByKey.get(paneKey) ?? null;
  }

  public async sendFeishuMessage(
    paneKey: string,
    text: string,
    options?: { mode?: 'queue' | 'steer' }
  ): Promise<SendFeishuMessageResponse> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed || parsed.hostId !== 'local' || !isFeishuPaneId(parsed.paneId)) {
      throw new Error(`Invalid Feishu session paneKey: ${paneKey}`);
    }
    if (!this.feishuMonitor) {
      throw new Error('Feishu Agent monitor unavailable');
    }

    const session = this.feishuMonitor.findSessionByPaneId(parsed.paneId);
    if (!session) {
      throw new Error(`Feishu session not found: ${paneKey}`);
    }

    // When the Feishu local bridge is enabled, ALWAYS route Feishu conversation sends through
    // kata-feishu-agent first so both the user prompt card and the agent reply sync natively into
    // Feishu mobile/desktop (never silently diverting into a background local tmux pane).
    if (!this.feishuMonitor.isLocalBridgeEnabled() && session.conversationId) {
      const liveTmuxPane = (this.hostCaches.get('local')?.panes ?? []).find(
        (p) => (p.sourceKind ?? 'tmux') === 'tmux' && p.conversationId === session.conversationId
      );
      if (liveTmuxPane) {
        const tmuxParsed = parsePaneKey(liveTmuxPane.key);
        if (tmuxParsed) {
          await this.localDriver.sendText(tmuxParsed.paneId, text, true);
          this.setPaneRead(paneKey, false);
          this.setPaneRead(liveTmuxPane.key, false);
          if (this.paneByKey.get(paneKey)?.archived) {
            this.setPaneArchived(paneKey, false);
          }
          setTimeout(() => void this.pollHost('local'), 250);
          return { ok: true, delivery: 'tmux', paneKey: liveTmuxPane.key };
        }
      }
    }

    const result = await this.feishuMonitor.sendFollowUpMessage(parsed.paneId, text, options);
    if (this.paneByKey.has(paneKey)) {
      this.setPaneRead(paneKey, false);
      if (this.paneByKey.get(paneKey)?.archived) {
        this.setPaneArchived(paneKey, false);
      }
    }
    void this.pollHost('local').catch(() => {});
    setTimeout(() => void this.pollHost('local'), 250);
    return {
      ok: true,
      delivery: result.delivery,
      paneKey,
      queued: result.queued,
      queueLength: result.queueLength,
      steered: result.steered,
      ...(result.itemId !== undefined ? { itemId: result.itemId } : {}),
    };
  }

  public async handleFeishuCardAction(
    paneKey: string,
    req: FeishuCardActionRequest
  ): Promise<FeishuCardActionResponse> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed || parsed.hostId !== 'local' || !isFeishuPaneId(parsed.paneId)) {
      throw new Error(`Invalid Feishu session paneKey: ${paneKey}`);
    }
    if (!this.feishuMonitor) {
      throw new Error('Feishu Agent monitor unavailable');
    }
    const result = await this.feishuMonitor.handleCardAction(parsed.paneId, req);
    await this.pollHost('local').catch(() => {});
    return result;
  }

  public async cancelFeishuTurn(paneKey: string): Promise<boolean> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed || parsed.hostId !== 'local' || !isFeishuPaneId(parsed.paneId)) {
      throw new Error(`Invalid Feishu session paneKey: ${paneKey}`);
    }
    if (!this.feishuMonitor) return false;
    const cancelled = await this.feishuMonitor.cancelWebTurn(parsed.paneId);
    await this.pollHost('local').catch(() => {});
    return cancelled;
  }

  public async openFeishuInTmux(
    paneKey: string,
    opts: OpenFeishuInTmuxRequest = {}
  ): Promise<OpenFeishuInTmuxResponse> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed || parsed.hostId !== 'local' || !isFeishuPaneId(parsed.paneId)) {
      throw new Error(`Invalid Feishu session paneKey: ${paneKey}`);
    }
    const targetSession = opts.sessionName?.trim() || 'feishu';
    if (isVirtualSessionId(targetSession) || isVirtualSessionName(targetSession)) {
      throw new Error(`${targetSession} 虚拟分组不能作为 tmux 目标会话`);
    }
    if (!this.feishuMonitor) {
      throw new Error('Feishu Agent monitor unavailable');
    }

    const session = this.feishuMonitor.findSessionByPaneId(parsed.paneId);
    if (!session) {
      throw new Error(`Feishu session not found: ${paneKey}`);
    }

    if (session.conversationId) {
      const existing = (this.hostCaches.get('local')?.panes ?? []).find(
        (p) => (p.sourceKind ?? 'tmux') === 'tmux' && p.conversationId === session.conversationId
      );
      if (existing) {
        return {
          ok: true,
          sessionName: existing.sessionName,
          paneId: existing.paneId,
          paneKey: existing.key,
          alreadyOpen: true,
        };
      }
    }

    if (!this.localDriver.openOrCreateWindow) {
      throw new Error('Local tmux driver does not support opening windows');
    }

    const bin = this.feishuMonitor.resolveAgyBinaryForSession(session);
    const cmdParts = [shellQuote(bin)];
    if (session.conversationId) {
      cmdParts.push(`--conversation=${shellQuote(session.conversationId)}`);
    }
    if (session.meta.modelOverride) {
      cmdParts.push('--model', shellQuote(session.meta.modelOverride));
    }

    const cwd = fs.existsSync(session.workspacePath) ? session.workspacePath : os.homedir();
    const rawPane = this.paneByKey.get(paneKey);
    const defaultWinName = (
      opts.windowName?.trim() ||
      rawPane?.customAlias ||
      rawPane?.conversationTitle ||
      session.workspaceName ||
      'feishu'
    )
      .replace(/[^\p{L}\p{N}_.-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28) || 'feishu';

    const opened = await this.localDriver.openOrCreateWindow(targetSession, {
      windowName: defaultWinName,
      cwd,
      command: cmdParts.join(' '),
    });

    await this.pollHost('local');
    const newPaneKey = makePaneKey('local', opened.paneId);
    return {
      ok: true,
      sessionName: opened.sessionName,
      paneId: opened.paneId,
      paneKey: newPaneKey,
      alreadyOpen: false,
    };
  }

  public async renameSession(req: RenameSessionRequest): Promise<void> {
    const targetName = req.sessionName.trim();
    if (targetName === FEISHU_SESSION_NAME || targetName === FEISHU_SESSION_ID) {
      throw new Error('feishu-agent 虚拟分组不支持改名，请在具体对话内修改 Session 配置');
    }
    if (targetName === KITTY_SESSION_NAME || targetName === KITTY_SESSION_ID) {
      throw new Error('kitty 虚拟分组不支持 tmux 会话改名');
    }
    if (targetName === STANDALONE_SESSION_NAME || targetName === STANDALONE_SESSION_ID) {
      throw new Error('standalone 虚拟分组不支持 tmux 会话改名');
    }
    if (
      targetName === ANTIGRAVITY_APP_SESSION_NAME ||
      targetName === ANTIGRAVITY_APP_SESSION_ID
    ) {
      throw new Error('antigravity-app 虚拟分组不支持 tmux 会话改名');
    }
    const driver = this.getDriver(req.hostId);
    if (!driver || !driver.renameSession) {
      throw new Error(`Session rename unsupported for host: ${req.hostId}`);
    }
    await driver.renameSession(req.sessionName, req.newSessionName);
    await this.pollHost(req.hostId);
  }

  public async sendKey(paneKey: string, key: string): Promise<void> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed) throw new Error(`Invalid paneKey: ${paneKey}`);
    if (this.isStandalonePane(parsed.paneId)) {
      throw new Error('独立终端仅支持只读监控，暂不支持发送按键');
    }
    if (this.isAntigravityAppPane(parsed.paneId)) {
      throw new Error('Antigravity App 对话仅支持只读监控，暂不支持发送按键');
    }
    if (parsed.hostId === 'local' && isFeishuPaneId(parsed.paneId)) {
      throw new Error('飞书会话不支持发送终端按键');
    }
    if (this.isLocalKittyPane(parsed.hostId, parsed.paneId)) {
      if (!this.kittyDriver) throw new Error('Kitty remote-control driver unavailable');
      await this.kittyDriver.sendKey(parsed.paneId, key);
      setTimeout(() => {
        void this.pollHost('local');
      }, 250);
      return;
    }
    const driver = this.getDriver(parsed.hostId);
    if (!driver) throw new Error(`Unknown host: ${parsed.hostId}`);

    await driver.sendKey(parsed.paneId, key);
    setTimeout(() => {
      void this.pollHost(parsed.hostId);
    }, 250);
  }

  public async pasteImage(
    paneKey: string,
    imageBytes: Buffer,
    mimeType: string
  ): Promise<{ mode: 'clipboard' | 'path'; path: string }> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed) throw new Error(`Invalid paneKey: ${paneKey}`);
    if (this.isStandalonePane(parsed.paneId)) {
      throw new Error('独立终端仅支持只读监控，暂不支持粘贴图片');
    }
    if (this.isAntigravityAppPane(parsed.paneId)) {
      throw new Error('Antigravity App 对话仅支持只读监控，暂不支持粘贴图片');
    }
    if (parsed.hostId === 'local' && isFeishuPaneId(parsed.paneId)) {
      throw new Error('飞书会话请使用专用图片上传接口');
    }
    if (this.isLocalKittyPane(parsed.hostId, parsed.paneId)) {
      if (!this.kittyDriver || !this.kittyDriver.pasteImage) {
        throw new Error('Image paste unsupported for Kitty windows');
      }
      const res = await this.kittyDriver.pasteImage(parsed.paneId, imageBytes, mimeType);
      if (this.paneByKey.has(paneKey)) {
        this.setPaneRead(paneKey, false);
      }
      setTimeout(() => {
        void this.pollHost('local');
      }, 250);
      return res;
    }
    const driver = this.getDriver(parsed.hostId);
    if (!driver || !driver.pasteImage) {
      throw new Error(`Image paste unsupported for host: ${parsed.hostId}`);
    }

    const res = await driver.pasteImage(parsed.paneId, imageBytes, mimeType);
    if (this.paneByKey.has(paneKey)) {
      this.setPaneRead(paneKey, false);
    }
    setTimeout(() => {
      void this.pollHost(parsed.hostId);
    }, 250);
    return res;
  }

  public async toggleZoomPane(
    paneKey: string,
    zoomed?: boolean
  ): Promise<{ changed: boolean; zoomed: boolean }> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed) throw new Error(`Invalid paneKey: ${paneKey}`);
    if (
      this.isLocalKittyPane(parsed.hostId, parsed.paneId) ||
      this.isStandalonePane(parsed.paneId) ||
      this.isAntigravityAppPane(parsed.paneId) ||
      (parsed.hostId === 'local' && isFeishuPaneId(parsed.paneId))
    ) {
      throw new Error('仅 tmux 窗格支持缩放操作');
    }
    const driver = this.getDriver(parsed.hostId);
    if (!driver) throw new Error(`Zoom unsupported for host: ${parsed.hostId}`);

    const prevChain = this.zoomChains.get(parsed.hostId) ?? Promise.resolve();
    const task = prevChain
      .catch(() => {})
      .then(async (): Promise<{ changed: boolean; zoomed: boolean }> => {
        let result: { changed: boolean; zoomed: boolean };
        if (zoomed !== undefined) {
          if (!driver.setPaneZoom) throw new Error(`Zoom unsupported for host: ${parsed.hostId}`);
          result = await driver.setPaneZoom(parsed.paneId, zoomed);
        } else {
          if (!driver.toggleZoomPane) throw new Error(`Zoom unsupported for host: ${parsed.hostId}`);
          await driver.toggleZoomPane(parsed.paneId);
          const prevZoomed = this.paneByKey.get(paneKey)?.windowZoomed ?? false;
          result = { changed: true, zoomed: !prevZoomed };
        }

        const prevCachedPane = this.paneByKey.get(paneKey);
        const cachedZoomed = prevCachedPane?.windowZoomed;
        const cachedActive = prevCachedPane?.active;
        const mutationSeq = ++this.zoomMutationSeq;

        if (prevCachedPane) {
          const windowKey = `${parsed.hostId}::${prevCachedPane.windowId}`;
          this.recentWindowZoomMutations.set(windowKey, {
            paneKey,
            zoomed: result.zoomed,
            seq: mutationSeq,
          });
          this.applyCachedWindowZoomState(
            parsed.hostId,
            prevCachedPane.windowId,
            paneKey,
            result.zoomed
          );
        }

        if (
          result.changed ||
          (cachedZoomed !== undefined && cachedZoomed !== result.zoomed) ||
          (result.zoomed && cachedActive === false)
        ) {
          void this.refreshHostNow(parsed.hostId);
        }
        return result;
      });

    this.zoomChains.set(parsed.hostId, task);
    return task;
  }

  public async resizePaneWindow(
    paneKey: string,
    cols: number,
    rows: number,
    restoreWindowSize?: TmuxWindowSizeMode
  ): Promise<WindowResizeResult> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed) throw new Error(`Invalid paneKey: ${paneKey}`);
    if (
      this.isLocalKittyPane(parsed.hostId, parsed.paneId) ||
      this.isStandalonePane(parsed.paneId) ||
      this.isAntigravityAppPane(parsed.paneId) ||
      (parsed.hostId === 'local' && isFeishuPaneId(parsed.paneId))
    ) {
      throw new Error('仅 tmux 窗格支持临时调整窗口尺寸');
    }
    const driver = this.getDriver(parsed.hostId);
    if (!driver || !driver.resizeWindow) {
      throw new Error(`Resize window unsupported for host: ${parsed.hostId}`);
    }

    const prevChain = this.zoomChains.get(parsed.hostId) ?? Promise.resolve();
    const task = prevChain
      .catch(() => {})
      .then(async (): Promise<WindowResizeResult> => {
        const res = await driver.resizeWindow!(parsed.paneId, cols, rows, restoreWindowSize);
        const mutationSeq = ++this.zoomMutationSeq;
        this.recentPaneResizeMutations.set(paneKey, {
          width: res.width,
          height: res.height,
          seq: mutationSeq,
        });
        const cachedPane = this.paneByKey.get(paneKey);
        if (cachedPane && (cachedPane.width !== res.width || cachedPane.height !== res.height)) {
          this.updateCachedPane({
            ...cachedPane,
            width: res.width,
            height: res.height,
          });
        }
        setTimeout(() => {
          void this.refreshHostNow(parsed.hostId);
        }, 120);
        return res;
      });
    this.zoomChains.set(parsed.hostId, task);
    return task;
  }

  public setPaneRead(paneKey: string, unread: boolean): PaneInfo | null {
    const pane = this.paneByKey.get(paneKey);
    const runtime = this.paneRuntime.get(paneKey);
    const now = Date.now();
    const lastReadAt = unread ? (runtime?.lastReadAt ?? null) : now;

    if (!pane || !runtime) {
      this.db.upsertPaneState(paneKey, {
        unread,
        monitoringReplyUnread: false,
        savedUnreadBeforeActive: false,
        lastReadAt,
      });
      return null;
    }

    runtime.unread = unread;
    runtime.savedUnreadBeforeActive = false;
    runtime.lastReadAt = lastReadAt;
    if (!unread) {
      runtime.monitoringReplyUnread = false;
      runtime.savedMonitoringReplyUnread = false;
      if (runtime.status === 'completed') {
        runtime.status = 'idle';
        runtime.statusReason = null;
      }
    } else if (runtime.status === 'monitoring') {
      if (runtime.hasReplyForLatestPrompt && runtime.latestReply) {
        runtime.monitoringReplyUnread = true;
      }
    } else if (runtime.status === 'idle' && runtime.lastCompletedAt !== null) {
      runtime.status = 'completed';
    }

    this.db.upsertPaneState(paneKey, {
      unread: runtime.unread,
      monitoringReplyUnread: Boolean(runtime.monitoringReplyUnread),
      savedUnreadBeforeActive: false,
      lastReadAt: runtime.lastReadAt,
    });

    const { monitoringReplyUnread: _prevMru, ...paneBase } = pane;
    const updatedPane: PaneInfo = {
      ...paneBase,
      ...(runtime.monitoringReplyUnread ? { monitoringReplyUnread: true } : {}),
      unread: runtime.unread,
      lastReadAt: runtime.lastReadAt,
      status: runtime.status,
      statusReason: runtime.statusReason,
    };

    this.updateCachedPane(updatedPane);
    return updatedPane;
  }

  private applyPaneArchiveState(
    pane: PaneInfo,
    persisted: PersistedPaneState | null,
    now: number
  ): PaneInfo {
    const evalRes = evaluateConversationArchive({
      sourceKind: pane.sourceKind ?? 'tmux',
      status: pane.status,
      goalProgress: pane.goalProgress,
      pinned: pane.pinned,
      lastCompletedAt: pane.lastCompletedAt,
      lastPromptAt: pane.lastPromptAt,
      lastActivityAt: pane.lastActivityAt,
      latestReplyCapturedAt: pane.latestReply?.capturedAt ?? null,
      persistedArchivedAt: persisted?.archivedAt ?? null,
      persistedUnarchivedAt: persisted?.unarchivedAt ?? null,
      isOpenInApp: pane.antigravityAppMeta?.isOpenInApp === true,
      isArchivedInApp: pane.antigravityAppMeta?.isArchivedInApp === true,
      retentionDays: this.settings.conversationRetentionDays,
      now,
    });

    if (evalRes.shouldClearPersistedArchive) {
      this.db.clearPaneArchivedOnWake(pane.key, now);
    }

    if (evalRes.archived) {
      return {
        ...pane,
        archived: true,
        archiveReason: evalRes.archiveReason,
        archivedAt: evalRes.archivedAt,
      };
    }

    if (
      pane.archived !== undefined ||
      pane.archiveReason !== undefined ||
      pane.archivedAt !== undefined
    ) {
      const { archived: _a, archiveReason: _r, archivedAt: _t, ...clean } = pane;
      return clean;
    }
    return pane;
  }

  private recomputeAllArchiveStates(now: number = Date.now()): void {
    const persistedMap = this.db.getAllPaneStates();
    let anyChanged = false;

    for (const cache of this.hostCaches.values()) {
      let hostChanged = false;
      cache.panes = cache.panes.map((pane) => {
        const persisted = persistedMap.get(pane.key) ?? null;
        if (!isPersistentConversationSource(pane.sourceKind) && !pane.archived && !persisted?.archivedAt) {
          return pane;
        }
        const nextPane = this.applyPaneArchiveState(pane, persisted, now);
        if (
          nextPane.archived !== pane.archived ||
          nextPane.archiveReason !== pane.archiveReason ||
          nextPane.archivedAt !== pane.archivedAt
        ) {
          hostChanged = true;
          anyChanged = true;
        }
        this.paneByKey.set(nextPane.key, nextPane);
        return nextPane;
      });
      if (hostChanged) {
        cache.hostInfo = { ...cache.hostInfo, stats: computeHostStats(cache.panes) };
      }
    }

    if (anyChanged) {
      this.snapshot = this.rebuildSnapshot();
      this.emit('snapshot', this.snapshot);
    }
  }

  public setPanePin(paneKey: string, pinned: boolean): PaneInfo | null {
    const pane = this.paneByKey.get(paneKey);
    const runtime = this.paneRuntime.get(paneKey);
    const now = Date.now();

    const persisted = this.db.setPanePinned(paneKey, pinned, now);

    if (!pane || !runtime) return null;

    runtime.pinned = pinned;
    const updatedPane = this.applyPaneArchiveState({ ...pane, pinned }, persisted, now);
    this.updateCachedPane(updatedPane);
    return updatedPane;
  }

  public setPaneArchived(paneKey: string, archived: boolean): PaneInfo | null {
    const pane = this.paneByKey.get(paneKey);
    const runtime = this.paneRuntime.get(paneKey);
    const now = Date.now();

    if (pane) {
      const isLive =
        pane.status === 'running' ||
        pane.status === 'needs_attention' ||
        pane.status === 'monitoring' ||
        Boolean(pane.goalProgress?.active);
      if (archived && isLive) {
        this.db.clearPaneArchivedOnWake(paneKey, now);
        return pane;
      }
    }

    const persisted = this.db.setPaneArchived(paneKey, archived, now);
    if (!pane || !runtime) return null;

    if (archived) {
      runtime.pinned = false;
      runtime.unread = false;
      runtime.savedUnreadBeforeActive = false;
      runtime.monitoringReplyUnread = false;
      runtime.savedMonitoringReplyUnread = false;
      runtime.lastReadAt = now;
      if (runtime.status === 'completed') {
        runtime.status = 'idle';
        runtime.statusReason = null;
      }
    }

    const { monitoringReplyUnread: _prevMru, ...paneBase } = pane;
    const basePane: PaneInfo = {
      ...paneBase,
      ...(runtime.monitoringReplyUnread ? { monitoringReplyUnread: true } : {}),
      pinned: runtime.pinned,
      unread: runtime.unread,
      lastReadAt: runtime.lastReadAt,
      status: runtime.status,
      statusReason: runtime.statusReason,
    };

    const updatedPane = this.applyPaneArchiveState(basePane, persisted, now);
    this.updateCachedPane(updatedPane);
    return updatedPane;
  }

  public archiveStalePanes(opts: ArchiveStalePanesOptions): ArchiveStalePanesResult {
    const olderThanDays = Math.max(0, Math.min(365, Math.round(opts.olderThanDays)));
    const now = Date.now();
    const cutoffMs = olderThanDays === 0 ? Number.POSITIVE_INFINITY : now - olderThanDays * 86_400_000;

    const candidateKeys: string[] = [];
    for (const pane of this.paneByKey.values()) {
      if (opts.hostId && pane.hostId !== opts.hostId) continue;
      if (!isPersistentConversationSource(pane.sourceKind)) continue;
      if (opts.sourceKind && pane.sourceKind !== opts.sourceKind) continue;
      if (pane.archived) continue;
      if (pane.pinned) continue;
      if (pane.antigravityAppMeta?.isOpenInApp) continue;

      const isLive =
        pane.status === 'running' ||
        pane.status === 'needs_attention' ||
        pane.status === 'monitoring' ||
        Boolean(pane.goalProgress?.active);
      if (isLive) continue;

      if (olderThanDays > 0) {
        const recencyTs = Math.max(
          pane.lastCompletedAt ?? 0,
          pane.latestReply?.capturedAt ?? 0,
          pane.lastActivityAt ?? 0,
          pane.lastPromptAt ?? 0
        );
        if (recencyTs <= 0 || recencyTs >= cutoffMs) continue;
      }

      candidateKeys.push(pane.key);
    }

    const archivedKeys = this.db.archiveStalePanes(candidateKeys, now);
    if (archivedKeys.length === 0) {
      return { archivedCount: 0, archivedKeys: [] };
    }

    const archivedSet = new Set(archivedKeys);
    for (const paneKey of archivedSet) {
      const pane = this.paneByKey.get(paneKey);
      const runtime = this.paneRuntime.get(paneKey);
      if (!pane) continue;
      if (runtime) {
        runtime.pinned = false;
        runtime.unread = false;
        runtime.savedUnreadBeforeActive = false;
        runtime.monitoringReplyUnread = false;
        runtime.savedMonitoringReplyUnread = false;
        runtime.lastReadAt = now;
        if (runtime.status === 'completed') {
          runtime.status = 'idle';
          runtime.statusReason = null;
        }
      }
      const { monitoringReplyUnread: _prevMru, ...paneBase } = pane;
      const updatedPane: PaneInfo = {
        ...paneBase,
        pinned: false,
        unread: false,
        lastReadAt: now,
        status: pane.status === 'completed' ? 'idle' : pane.status,
        statusReason: pane.status === 'completed' ? null : pane.statusReason,
        archived: true,
        archiveReason: 'manual',
        archivedAt: now,
      };
      this.paneByKey.set(paneKey, updatedPane);
    }

    for (const cache of this.hostCaches.values()) {
      if (opts.hostId && cache.hostInfo.id !== opts.hostId) continue;
      cache.panes = cache.panes.map((p) => this.paneByKey.get(p.key) ?? p);
      cache.hostInfo = { ...cache.hostInfo, stats: computeHostStats(cache.panes) };
    }

    this.snapshot = this.rebuildSnapshot();
    this.emit('snapshot', this.snapshot);

    return { archivedCount: archivedKeys.length, archivedKeys };
  }

  public updatePaneMeta(paneKey: string, customAlias: string | null): PaneInfo | null {
    const cleaned = customAlias && customAlias.trim().length > 0 ? customAlias.trim().slice(0, 120) : null;
    const pane = this.paneByKey.get(paneKey);
    const runtime = this.paneRuntime.get(paneKey);

    this.db.upsertPaneState(paneKey, { customAlias: cleaned });

    if (!pane || !runtime) return null;

    runtime.customAlias = cleaned;
    const updatedPane: PaneInfo = { ...pane, customAlias: cleaned };
    this.updateCachedPane(updatedPane);
    return updatedPane;
  }

  public markAllRead(hostId?: string): number {
    const dbCount = this.db.markAllRead(hostId);
    const now = Date.now();
    let changed = 0;

    for (const [paneKey, pane] of this.paneByKey.entries()) {
      if (hostId && pane.hostId !== hostId) continue;
      if (!pane.unread && !pane.monitoringReplyUnread) continue;
      const runtime = this.paneRuntime.get(paneKey);
      if (runtime) {
        runtime.unread = false;
        runtime.savedUnreadBeforeActive = false;
        runtime.monitoringReplyUnread = false;
        runtime.savedMonitoringReplyUnread = false;
        runtime.lastReadAt = now;
        if (runtime.status === 'completed') {
          runtime.status = 'idle';
          runtime.statusReason = null;
        }
      }
      const { monitoringReplyUnread: _prevMru, ...paneBase } = pane;
      const updated: PaneInfo = {
        ...paneBase,
        unread: false,
        lastReadAt: now,
        status: pane.status === 'completed' ? 'idle' : pane.status,
        statusReason: pane.status === 'completed' ? null : pane.statusReason,
      };
      this.paneByKey.set(paneKey, updated);
      changed++;
    }

    for (const cache of this.hostCaches.values()) {
      if (hostId && cache.hostInfo.id !== hostId) continue;
      cache.panes = cache.panes.map((p) => this.paneByKey.get(p.key) ?? p);
      cache.hostInfo = { ...cache.hostInfo, stats: computeHostStats(cache.panes) };
    }

    this.snapshot = this.rebuildSnapshot();
    this.emit('snapshot', this.snapshot);
    return Math.max(dbCount, changed);
  }

  public async newWindow(req: NewWindowRequest): Promise<NewWindowResponse> {
    const driver = this.getDriver(req.hostId);
    if (!driver) throw new Error(`Unknown host: ${req.hostId}`);

    const mode: NewTmuxTargetMode = req.mode ?? 'window';
    const targetSession = req.sessionName.trim();
    if (
      targetSession === FEISHU_SESSION_NAME ||
      targetSession === FEISHU_SESSION_ID ||
      req.windowId === FEISHU_WINDOW_ID
    ) {
      throw new Error('feishu-agent 虚拟分组不支持直接创建 tmux 窗口或窗格');
    }
    if (
      targetSession === KITTY_SESSION_NAME ||
      targetSession === KITTY_SESSION_ID ||
      req.windowId?.startsWith('@kitty:')
    ) {
      throw new Error('kitty 虚拟分组不支持直接创建 tmux 窗口或窗格');
    }
    if (
      targetSession === STANDALONE_SESSION_NAME ||
      targetSession === STANDALONE_SESSION_ID ||
      req.windowId?.startsWith('@standalone:')
    ) {
      throw new Error('standalone 虚拟分组不支持直接创建 tmux 窗口或窗格');
    }
    if (
      targetSession === ANTIGRAVITY_APP_SESSION_NAME ||
      targetSession === ANTIGRAVITY_APP_SESSION_ID ||
      req.windowId?.startsWith('@agyapp:')
    ) {
      throw new Error('antigravity-app 虚拟分组不支持直接创建 tmux 窗口或窗格');
    }

    let created: { paneId: string; sessionName: string; windowId: string; windowIndex: number };
    if (mode === 'pane') {
      if (!driver.createPaneInWindow) {
        throw new Error(`Creating panes inside windows is unsupported for host: ${req.hostId}`);
      }
      created = await driver.createPaneInWindow(
        {
          sessionName: req.sessionName,
          windowId: req.windowId,
          windowIndex: req.windowIndex,
        },
        {
          cwd: req.cwd,
          command: req.command,
        }
      );
    } else if (driver.createWindow) {
      created = await driver.createWindow(req.sessionName, {
        windowName: req.windowName,
        cwd: req.cwd,
        command: req.command,
      });
    } else {
      await driver.newWindow(req.sessionName, {
        windowName: req.windowName,
        cwd: req.cwd,
        command: req.command,
      });
      await this.refreshHostNow(req.hostId);
      const fallbackPane = (this.hostCaches.get(req.hostId)?.panes ?? []).find(
        (p) => p.sessionName === req.sessionName.trim() && (p.sourceKind ?? 'tmux') === 'tmux'
      );
      const paneId = fallbackPane?.paneId ?? '%0';
      return {
        ok: true,
        mode,
        paneId,
        paneKey: makePaneKey(req.hostId, paneId),
        sessionName: fallbackPane?.sessionName ?? req.sessionName.trim(),
        windowId: fallbackPane?.windowId ?? '@0',
        windowIndex: fallbackPane?.windowIndex ?? 0,
      };
    }

    await this.refreshHostNow(req.hostId);
    const paneKey = makePaneKey(req.hostId, created.paneId);
    if (!this.paneByKey.has(paneKey)) {
      throw new Error(
        `新创建的 tmux ${mode === 'pane' ? '窗格' : '窗口'} (${created.sessionName}:${created.windowIndex} ${created.paneId}) 未保持存活，请检查目标目录或 Shell 配置`
      );
    }
    return {
      ok: true,
      mode,
      paneId: created.paneId,
      paneKey,
      sessionName: created.sessionName,
      windowId: created.windowId,
      windowIndex: created.windowIndex,
    };
  }

  public async movePane(req: MovePaneRequest): Promise<MovePaneResponse> {
    const sourcePaneKey = req.sourcePaneKey?.trim();
    const targetHostId = req.targetHostId?.trim();
    const targetSessionName = req.targetSessionName?.trim();
    const targetWindowId =
      req.targetWindowId !== undefined ? req.targetWindowId.trim() : undefined;

    if (!sourcePaneKey) {
      throw new Error('sourcePaneKey is required');
    }
    if (!targetHostId) {
      throw new Error('targetHostId is required');
    }
    if (!targetSessionName) {
      throw new Error('targetSessionName is required');
    }
    if (req.targetWindowId !== undefined && !targetWindowId) {
      throw new Error('targetWindowId cannot be empty');
    }

    const parsed = parsePaneKey(sourcePaneKey);
    if (!parsed) {
      throw new Error(`Invalid sourcePaneKey: ${sourcePaneKey}`);
    }

    if (
      isFeishuPaneId(parsed.paneId) ||
      isAntigravityAppPaneId(parsed.paneId) ||
      isKittyPaneId(parsed.paneId) ||
      isStandalonePaneId(parsed.paneId) ||
      /^(?:feishu|agyapp|kitty|standalone):/i.test(parsed.paneId) ||
      !isTmuxPaneIdOrScoped(parsed.paneId) ||
      (parsed.hostId !== 'local' && parseScopedTmuxPaneId(parsed.paneId) !== null)
    ) {
      throw new Error('Only tmux terminal panes can be moved');
    }

    const sourcePane = this.paneByKey.get(sourcePaneKey);
    if (sourcePane) {
      if (sourcePane.sourceKind !== undefined && sourcePane.sourceKind !== 'tmux') {
        throw new Error('Only tmux terminal panes can be moved');
      }
      if (
        isVirtualSessionName(sourcePane.sessionName) ||
        isVirtualSessionId(sourcePane.sessionId) ||
        NON_TMUX_MOVE_TARGET_SESSIONS.has(sourcePane.sessionName)
      ) {
        throw new Error('Only tmux terminal panes can be moved');
      }
    }

    if (parsed.hostId !== targetHostId) {
      throw new Error('Cannot move tmux pane across different hosts');
    }

    if (
      isVirtualSessionName(targetSessionName) ||
      isVirtualSessionId(targetSessionName) ||
      NON_TMUX_MOVE_TARGET_SESSIONS.has(targetSessionName)
    ) {
      throw new Error(`Cannot move tmux pane into non-tmux session: ${targetSessionName}`);
    }

    const scopedSource = parseScopedTmuxPaneId(parsed.paneId);
    const sourceSocket = sourcePane?.tmuxSocket ?? scopedSource?.socketName;

    if (targetWindowId !== undefined) {
      if (
        targetWindowId === FEISHU_WINDOW_ID ||
        targetWindowId.startsWith('@kitty:') ||
        targetWindowId.startsWith('@standalone:') ||
        targetWindowId.startsWith('@agyapp:')
      ) {
        throw new Error(`Cannot move tmux pane into non-tmux window: ${targetWindowId}`);
      }
      const isRawWin = /^@\d+$/.test(targetWindowId);
      const scopedTargetWin =
        targetHostId === 'local' ? parseScopedTmuxWindowId(targetWindowId) : null;
      if (!isRawWin && !scopedTargetWin) {
        throw new Error(`Invalid targetWindowId: ${targetWindowId}`);
      }
      const targetWinSocket = scopedTargetWin?.socketName;
      if (sourceSocket !== targetWinSocket) {
        throw new Error('Cannot move tmux pane across different tmux sockets');
      }
    }

    const hostPanes = this.hostCaches.get(targetHostId)?.panes ?? [];

    if (targetWindowId !== undefined) {
      const targetWindowPanes = hostPanes.filter((p) => p.windowId === targetWindowId);
      if (targetWindowPanes.some((p) => (p.sourceKind ?? 'tmux') !== 'tmux')) {
        throw new Error('Cannot move tmux pane into non-tmux window');
      }
      if (targetWindowPanes.some((p) => p.tmuxSocket !== sourceSocket)) {
        throw new Error('Cannot move tmux pane across different tmux sockets');
      }
      if (
        targetWindowPanes.length > 0 &&
        targetWindowPanes.every((p) => p.sessionName !== targetSessionName)
      ) {
        throw new Error(
          `Target window ${targetWindowId} does not belong to session ${targetSessionName}`
        );
      }
    }

    const targetSessionPanes = hostPanes.filter((p) => p.sessionName === targetSessionName);
    if (targetSessionPanes.length > 0) {
      const tmuxTargetSessionPanes = targetSessionPanes.filter(
        (p) => (p.sourceKind ?? 'tmux') === 'tmux'
      );
      if (tmuxTargetSessionPanes.length === 0) {
        throw new Error(`Cannot move tmux pane into non-tmux session: ${targetSessionName}`);
      }
      const targetSockets = new Set(tmuxTargetSessionPanes.map((p) => p.tmuxSocket));
      if (!targetSockets.has(sourceSocket)) {
        throw new Error('Cannot move tmux pane across different tmux sockets');
      }
    }

    const driver = this.getDriver(targetHostId);
    if (!driver || !driver.movePane) {
      throw new Error(`Moving panes is unsupported for host: ${targetHostId}`);
    }

    const moved = await driver.movePane(parsed.paneId, {
      sessionName: targetSessionName,
      windowId: targetWindowId,
      tmuxSocket: sourceSocket,
    });

    await this.refreshHostNow(targetHostId);

    return {
      ok: true,
      paneKey: makePaneKey(targetHostId, moved.paneId),
      sessionName: moved.sessionName,
      windowId: moved.windowId,
      windowIndex: moved.windowIndex,
    };
  }

  public async listHostPaths(
    hostId: string,
    query: string,
    limit?: number
  ): Promise<HostPathsResponse | null> {
    const driver = this.getDriver(hostId);
    if (!driver) return null;
    if (!driver.listPaths) {
      throw new Error(`Path autocomplete unsupported for host: ${hostId}`);
    }
    return driver.listPaths(query, limit);
  }

  public async listHostAgyVariants(
    hostId: string,
    refresh = false
  ): Promise<HostAgyVariantsResponse | null> {
    const driver = this.getDriver(hostId);
    if (!driver) return null;

    if (!refresh) {
      const cached = this.agyVariantCache.get(hostId);
      if (cached) return cached;
    }

    const variants = driver.listAgyVariants
      ? await driver.listAgyVariants()
      : driver.isLocal
        ? discoverLocalAgyVariants()
        : [];

    return this.agyVariantCache.set(hostId, variants);
  }

  public async switchPaneAgy(
    paneKey: string,
    req: SwitchAgyRequest
  ): Promise<SwitchAgyResponse> {
    const target = req.target?.trim() ?? '';
    if (!isValidAgyVariantName(target)) {
      throw new AgySwitchError(
        `Invalid target agy variant '${req.target}' (expected agy, agy2, agy3, ...)`,
        400
      );
    }

    const parsed = parsePaneKey(paneKey);
    if (!parsed) {
      throw new AgySwitchError(`Invalid paneKey: ${paneKey}`, 400);
    }

    if (
      isFeishuPaneId(parsed.paneId) ||
      isAntigravityAppPaneId(parsed.paneId) ||
      isStandalonePaneId(parsed.paneId) ||
      isKittyPaneId(parsed.paneId) ||
      /^(?:feishu|agyapp|kitty|standalone):/i.test(parsed.paneId) ||
      !isTmuxPaneIdOrScoped(parsed.paneId) ||
      (parsed.hostId !== 'local' && parseScopedTmuxPaneId(parsed.paneId) !== null)
    ) {
      throw new AgySwitchError('仅 tmux 窗格支持在线切换 agy 账号', 400);
    }

    const driver = this.getDriver(parsed.hostId);
    if (!driver) {
      throw new AgySwitchError(`Host not found: ${parsed.hostId}`, 404);
    }

    const pane = this.paneByKey.get(paneKey);
    if (!pane) {
      throw new AgySwitchError(`Pane not found: ${paneKey}`, 404);
    }
    if (pane.sourceKind !== undefined && pane.sourceKind !== 'tmux') {
      throw new AgySwitchError('仅 tmux 窗格支持在线切换 agy 账号', 400);
    }
    if (!isAgyAgentKind(pane.agentKind)) {
      throw new AgySwitchError('当前窗格未运行 Antigravity CLI (agy)', 400);
    }
    if (!driver.createAgySwitchTransport) {
      throw new AgySwitchError(`Host '${parsed.hostId}' does not support live agy switching`, 400);
    }

    if (this.switchingAgyPanes.has(paneKey)) {
      throw new AgySwitchError(
        '该窗格正在切换账号中，请稍候完成',
        409,
        'SWITCH_IN_PROGRESS'
      );
    }

    this.switchingAgyPanes.add(paneKey);
    this.suppressedAlertPanes.set(paneKey, Date.now() + 20_000);
    let didSwitch = false;

    try {
      let variantsRes = await this.listHostAgyVariants(parsed.hostId, false);
      let targetVariant = variantsRes?.variants.find((v) => v.name === target) ?? null;
      if (!targetVariant) {
        variantsRes = await this.listHostAgyVariants(parsed.hostId, true);
        targetVariant = variantsRes?.variants.find((v) => v.name === target) ?? null;
      }
      if (!targetVariant) {
        throw new AgySwitchError(
          `Target agy variant '${target}' is not installed on host '${parsed.hostId}'`,
          400
        );
      }

      const transport = driver.createAgySwitchTransport(parsed.paneId);
      const result = await executeAgySwitch(transport, {
        paneKey,
        targetVariant,
        isLocal: driver.isLocal,
        fallbackConversationId: pane.conversationId,
        fallbackVariant: pane.agyVariant ?? pane.agentKind,
        paneStatus: pane.status,
        hasActiveGoal: Boolean(pane.goalProgress?.active),
        force: Boolean(req.force),
        allowNewSession: Boolean(req.allowNewSession),
        timings: this.agySwitchTimings,
      });

      if (result.noop) {
        return {
          ...result.response,
          pane,
        };
      }

      didSwitch = true;
      this.suppressedAlertPanes.set(paneKey, Date.now() + 3500);
      if (driver.isLocal) {
        invalidateAgentDetectionCache(pane.pid);
      } else if (driver instanceof SshTmuxDriver) {
        driver.invalidateRemoteAgyCache();
      }

      const refreshDelayMs = this.agySwitchTimings?.postLaunchRefreshDelayMs ?? 450;
      if (refreshDelayMs > 0) {
        await delay(refreshDelayMs);
      }
      await this.refreshHostNow(parsed.hostId);

      if (refreshDelayMs > 0 && this.running) {
        const followUp = setTimeout(() => {
          this.pendingSwitchRefreshTimers.delete(followUp);
          if (driver.isLocal) {
            invalidateAgentDetectionCache(pane.pid);
          } else if (driver instanceof SshTmuxDriver) {
            driver.invalidateRemoteAgyCache();
          }
          void this.pollHost(parsed.hostId);
        }, 1200);
        followUp.unref?.();
        this.pendingSwitchRefreshTimers.add(followUp);
      }

      return {
        ...result.response,
        pane: this.paneByKey.get(paneKey) ?? pane,
      };
    } finally {
      this.switchingAgyPanes.delete(paneKey);
      if (!didSwitch) {
        this.suppressedAlertPanes.delete(paneKey);
      }
    }
  }

  public async killPane(paneKey: string): Promise<void> {
    const parsed = parsePaneKey(paneKey);
    if (!parsed) throw new Error(`Invalid paneKey: ${paneKey}`);
    if (this.isStandalonePane(parsed.paneId)) {
      throw new Error('独立终端进程为只读监控对象，不支持从监控面板关闭');
    }
    if (this.isAntigravityAppPane(parsed.paneId)) {
      throw new Error('Antigravity App 对话为只读监控对象，不支持关闭窗格，请使用归档功能');
    }
    if (parsed.hostId === 'local' && isFeishuPaneId(parsed.paneId)) {
      throw new Error('飞书虚拟会话不支持关闭窗格');
    }
    if (this.isLocalKittyPane(parsed.hostId, parsed.paneId)) {
      if (!this.kittyDriver) throw new Error('Kitty remote-control driver unavailable');
      await this.kittyDriver.closeWindow(parsed.paneId);
      setTimeout(() => {
        void this.pollHost('local');
      }, 250);
      return;
    }
    const driver = this.getDriver(parsed.hostId);
    if (!driver) throw new Error(`Unknown host: ${parsed.hostId}`);

    await driver.killPane(parsed.paneId);
    setTimeout(() => {
      void this.pollHost(parsed.hostId);
    }, 250);
  }

  private updateCachedPane(updatedPane: PaneInfo): void {
    this.paneByKey.set(updatedPane.key, updatedPane);
    const cache = this.hostCaches.get(updatedPane.hostId);
    if (cache) {
      cache.panes = cache.panes.map((p) => (p.key === updatedPane.key ? updatedPane : p));
      cache.hostInfo = { ...cache.hostInfo, stats: computeHostStats(cache.panes) };
    }
    this.snapshot = this.rebuildSnapshot();
    this.emit('snapshot', this.snapshot);
  }

  private applyCachedWindowZoomState(
    hostId: string,
    windowId: string,
    activePaneKey: string,
    zoomed: boolean
  ): void {
    const cache = this.hostCaches.get(hostId);
    if (!cache) return;
    let anyChanged = false;
    const nextPanes = cache.panes.map((p) => {
      if (p.windowId !== windowId) return p;
      const nextActive = zoomed ? p.key === activePaneKey : p.active;
      if (p.windowZoomed === zoomed && p.active === nextActive) return p;
      anyChanged = true;
      const updated: PaneInfo = {
        ...p,
        windowZoomed: zoomed,
        active: nextActive,
      };
      this.paneByKey.set(updated.key, updated);
      return updated;
    });
    if (!anyChanged) return;
    cache.panes = nextPanes;
    cache.hostInfo = { ...cache.hostInfo, stats: computeHostStats(cache.panes) };
    this.snapshot = this.rebuildSnapshot();
    this.emit('snapshot', this.snapshot);
  }

  // ---- Host Management ----

  public addHost(input: CreateHostRequest): HostInfo {
    const stored = this.db.createHost(input);
    const driver = new SshTmuxDriver({
      hostId: stored.id,
      sshHost: stored.sshHost,
      sshPort: stored.sshPort,
      sshUser: stored.sshUser,
      controlDir: this.sshControlDir,
    });
    this.sshDrivers.set(stored.id, driver);
    const hostInfo = this.createRemoteHostInfo(stored, driver);
    this.hostCaches.set(stored.id, {
      hostInfo,
      panes: [],
      rawSessionAttached: new Map(),
      rawWindowActive: new Map(),
      hydrated: false,
    });

    this.snapshot = this.rebuildSnapshot();
    this.emit('snapshot', this.snapshot);

    void this.pollHost(stored.id);
    return hostInfo;
  }

  public async updateHost(hostId: string, patch: UpdateHostRequest): Promise<HostInfo | null> {
    if (hostId === 'local') {
      throw new Error('Cannot modify built-in local host');
    }
    const existing = this.db.getRemoteHost(hostId);
    if (!existing) return null;

    const updated = this.db.updateHost(hostId, patch);
    if (!updated) return null;

    const connectionChanged =
      existing.sshHost !== updated.sshHost ||
      existing.sshPort !== updated.sshPort ||
      existing.sshUser !== updated.sshUser;

    let driver = this.sshDrivers.get(hostId);
    if (connectionChanged || !driver) {
      await driver?.dispose();
      driver = new SshTmuxDriver({
        hostId: updated.id,
        sshHost: updated.sshHost,
        sshPort: updated.sshPort,
        sshUser: updated.sshUser,
        controlDir: this.sshControlDir,
      });
      this.sshDrivers.set(hostId, driver);
    }

    const cache = this.hostCaches.get(hostId);
    const hostInfo = this.createRemoteHostInfo(updated, driver);
    if (cache) {
      cache.hostInfo = {
        ...hostInfo,
        stats: updated.enabled ? computeHostStats(cache.panes) : hostInfo.stats,
      };
      if (!updated.enabled) {
        for (const p of cache.panes) {
          this.paneByKey.delete(p.key);
          this.paneRuntime.delete(p.key);
        }
        cache.panes = [];
      }
    } else {
      this.hostCaches.set(hostId, {
        hostInfo,
        panes: [],
        rawSessionAttached: new Map(),
        rawWindowActive: new Map(),
        hydrated: false,
      });
    }

    this.snapshot = this.rebuildSnapshot();
    this.emit('snapshot', this.snapshot);

    if (updated.enabled) {
      this.hostBackoff.delete(hostId);
      void this.pollHost(hostId);
    }

    return this.hostCaches.get(hostId)!.hostInfo;
  }

  public async deleteHost(hostId: string): Promise<boolean> {
    if (hostId === 'local') {
      throw new Error('Cannot delete built-in local host');
    }
    const deleted = this.db.deleteHost(hostId);
    if (!deleted) return false;

    const driver = this.sshDrivers.get(hostId);
    if (driver) {
      this.sshDrivers.delete(hostId);
      await driver.dispose();
    }
    this.agyVariantCache.invalidate(hostId);

    const cache = this.hostCaches.get(hostId);
    if (cache) {
      for (const pane of cache.panes) {
        this.paneByKey.delete(pane.key);
        this.paneRuntime.delete(pane.key);
      }
      this.hostCaches.delete(hostId);
    }

    this.snapshot = this.rebuildSnapshot();
    this.emit('snapshot', this.snapshot);
    return true;
  }

  public async reconnectHost(hostId: string): Promise<HostInfo | null> {
    const driver = this.getDriver(hostId);
    const cache = this.hostCaches.get(hostId);
    if (!driver || !cache) return null;

    this.hostBackoff.delete(hostId);
    try {
      await driver.reconnect();
    } catch {
      // Driver status already reflects error state
    }
    await this.pollHost(hostId);
    return this.hostCaches.get(hostId)?.hostInfo ?? null;
  }

  // ---- Settings ----

  public getSettings(): AppSettings {
    return { ...this.settings };
  }

  public updateSettings(patch: Partial<AppSettings>): AppSettings {
    const prevRetentionDays = this.settings.conversationRetentionDays;
    this.settings = this.db.updateSettings(patch);
    if (
      patch.conversationRetentionDays !== undefined ||
      this.settings.conversationRetentionDays !== prevRetentionDays
    ) {
      this.recomputeAllArchiveStates(Date.now());
    }
    if (this.running) {
      this.scheduleNextPoll();
    }
    return { ...this.settings };
  }

  public async testWebhook(overrideUrl?: string): Promise<TestWebhookResponse> {
    return this.webhooks.sendTest(overrideUrl);
  }
}
