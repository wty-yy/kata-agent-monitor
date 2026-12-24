import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  AppSettings,
  CreateHostRequest,
  LatestReplySummary,
  UpdateHostRequest,
} from '@agent-monitor/shared';

export interface StoredHost {
  id: string;
  name: string;
  sshHost: string;
  sshPort?: number;
  sshUser?: string;
  enabled: boolean;
  order: number;
  createdAt: number;
}

export interface PersistedPaneState {
  paneKey: string;
  unread: boolean;
  pinned: boolean;
  customAlias: string | null;
  lastCompletedAt: number | null;
  lastReadAt: number | null;
  lastPromptAt?: number | null;
  latestReply: LatestReplySummary | null;
  updatedAt: number;
}

interface HostRow {
  id: string;
  name: string;
  ssh_host: string;
  ssh_port: number | null;
  ssh_user: string | null;
  enabled: number;
  sort_order: number;
  created_at: number;
}

interface PaneStateRow {
  pane_key: string;
  unread: number;
  pinned: number;
  custom_alias: string | null;
  last_completed_at: number | null;
  last_read_at: number | null;
  last_prompt_at: number | null;
  last_reply_json: string | null;
  updated_at: number;
}

export interface AppDatabaseOptions {
  dataDir: string;
  defaultPollIntervalMs: number;
  defaultSilenceThresholdMs: number;
}

const SETTINGS_ROW_KEY = 'app_settings';

export class AppDatabase {
  private readonly db: Database.Database;
  private readonly defaultSettings: AppSettings;

  constructor(options: AppDatabaseOptions) {
    fs.mkdirSync(options.dataDir, { recursive: true });
    const dbPath = path.join(options.dataDir, 'agent-monitor.db');
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('foreign_keys = ON');

    this.defaultSettings = {
      webhookUrl: '',
      webhookEnabled: false,
      webhookEvents: ['needs_attention', 'completed'],
      pollIntervalMs: options.defaultPollIntervalMs,
      silenceThresholdMs: options.defaultSilenceThresholdMs,
      soundEnabled: true,
      browserNotificationsEnabled: true,
      autoMarkReadDelayMs: 0,
    };

    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hosts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        ssh_host TEXT NOT NULL,
        ssh_port INTEGER,
        ssh_user TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 10,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pane_state (
        pane_key TEXT PRIMARY KEY,
        unread INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        custom_alias TEXT,
        last_completed_at INTEGER,
        last_read_at INTEGER,
        last_prompt_at INTEGER,
        last_reply_json TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const cols = this.db.prepare('PRAGMA table_info(pane_state)').all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === 'last_prompt_at')) {
      this.db.exec('ALTER TABLE pane_state ADD COLUMN last_prompt_at INTEGER');
    }
  }

  private mapHostRow(row: HostRow): StoredHost {
    return {
      id: row.id,
      name: row.name,
      sshHost: row.ssh_host,
      sshPort: row.ssh_port ?? undefined,
      sshUser: row.ssh_user ?? undefined,
      enabled: row.enabled !== 0,
      order: row.sort_order,
      createdAt: row.created_at,
    };
  }

  private mapPaneStateRow(row: PaneStateRow): PersistedPaneState {
    let latestReply: LatestReplySummary | null = null;
    if (row.last_reply_json) {
      try {
        latestReply = JSON.parse(row.last_reply_json) as LatestReplySummary;
      } catch {
        latestReply = null;
      }
    }
    return {
      paneKey: row.pane_key,
      unread: row.unread !== 0,
      pinned: row.pinned !== 0,
      customAlias: row.custom_alias,
      lastCompletedAt: row.last_completed_at,
      lastReadAt: row.last_read_at,
      lastPromptAt: row.last_prompt_at ?? null,
      latestReply,
      updatedAt: row.updated_at,
    };
  }

  // ---- Hosts ----

  public listRemoteHosts(): StoredHost[] {
    const rows = this.db
      .prepare('SELECT * FROM hosts ORDER BY sort_order ASC, created_at ASC')
      .all() as HostRow[];
    return rows.map((row) => this.mapHostRow(row));
  }

  public getRemoteHost(id: string): StoredHost | null {
    const row = this.db.prepare('SELECT * FROM hosts WHERE id = ?').get(id) as HostRow | undefined;
    return row ? this.mapHostRow(row) : null;
  }

  public createHost(input: CreateHostRequest): StoredHost {
    const now = Date.now();
    const slug = input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 20);
    const suffix = crypto.randomBytes(3).toString('hex');
    const id = slug && slug !== 'local' ? `${slug}-${suffix}` : `ssh-${suffix}`;

    const maxOrderRow = this.db
      .prepare('SELECT MAX(sort_order) AS max_order FROM hosts')
      .get() as { max_order: number | null };
    const nextOrder = Math.max(1, (maxOrderRow.max_order ?? 0) + 1);

    this.db
      .prepare(
        `INSERT INTO hosts (id, name, ssh_host, ssh_port, ssh_user, enabled, sort_order, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
      )
      .run(
        id,
        input.name.trim(),
        input.sshHost.trim(),
        input.sshPort ?? null,
        input.sshUser?.trim() || null,
        nextOrder,
        now
      );

    return this.getRemoteHost(id)!;
  }

  public updateHost(id: string, patch: UpdateHostRequest): StoredHost | null {
    const existing = this.getRemoteHost(id);
    if (!existing) return null;

    const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
    const nextSshHost = patch.sshHost !== undefined ? patch.sshHost.trim() : existing.sshHost;
    const nextSshPort = patch.sshPort !== undefined ? patch.sshPort : existing.sshPort;
    const nextSshUser =
      patch.sshUser !== undefined ? patch.sshUser.trim() || undefined : existing.sshUser;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    const nextOrder = patch.order !== undefined ? patch.order : existing.order;

    this.db
      .prepare(
        `UPDATE hosts
         SET name = ?, ssh_host = ?, ssh_port = ?, ssh_user = ?, enabled = ?, sort_order = ?
         WHERE id = ?`
      )
      .run(
        nextName,
        nextSshHost,
        nextSshPort ?? null,
        nextSshUser ?? null,
        nextEnabled ? 1 : 0,
        nextOrder,
        id
      );

    return this.getRemoteHost(id);
  }

  public deleteHost(id: string): boolean {
    const res = this.db.prepare('DELETE FROM hosts WHERE id = ?').run(id);
    if (res.changes > 0) {
      this.db.prepare('DELETE FROM pane_state WHERE pane_key LIKE ?').run(`${id}::%`);
      return true;
    }
    return false;
  }

  // ---- Pane State ----

  public getAllPaneStates(): Map<string, PersistedPaneState> {
    const rows = this.db.prepare('SELECT * FROM pane_state').all() as PaneStateRow[];
    const map = new Map<string, PersistedPaneState>();
    for (const row of rows) {
      map.set(row.pane_key, this.mapPaneStateRow(row));
    }
    return map;
  }

  public getPaneState(paneKey: string): PersistedPaneState | null {
    const row = this.db
      .prepare('SELECT * FROM pane_state WHERE pane_key = ?')
      .get(paneKey) as PaneStateRow | undefined;
    return row ? this.mapPaneStateRow(row) : null;
  }

  public upsertPaneState(
    paneKey: string,
    patch: Partial<Omit<PersistedPaneState, 'paneKey' | 'updatedAt'>>
  ): PersistedPaneState {
    const existing = this.getPaneState(paneKey);
    const now = Date.now();

    const next: PersistedPaneState = {
      paneKey,
      unread: patch.unread !== undefined ? patch.unread : (existing?.unread ?? false),
      pinned: patch.pinned !== undefined ? patch.pinned : (existing?.pinned ?? false),
      customAlias:
        patch.customAlias !== undefined ? patch.customAlias : (existing?.customAlias ?? null),
      lastCompletedAt:
        patch.lastCompletedAt !== undefined
          ? patch.lastCompletedAt
          : (existing?.lastCompletedAt ?? null),
      lastReadAt: patch.lastReadAt !== undefined ? patch.lastReadAt : (existing?.lastReadAt ?? null),
      lastPromptAt:
        patch.lastPromptAt !== undefined
          ? patch.lastPromptAt
          : (existing?.lastPromptAt ?? null),
      latestReply:
        patch.latestReply !== undefined ? patch.latestReply : (existing?.latestReply ?? null),
      updatedAt: now,
    };

    this.db
      .prepare(
        `INSERT INTO pane_state (
           pane_key, unread, pinned, custom_alias, last_completed_at, last_read_at, last_prompt_at, last_reply_json, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pane_key) DO UPDATE SET
           unread = excluded.unread,
           pinned = excluded.pinned,
           custom_alias = excluded.custom_alias,
           last_completed_at = excluded.last_completed_at,
           last_read_at = excluded.last_read_at,
           last_prompt_at = excluded.last_prompt_at,
           last_reply_json = excluded.last_reply_json,
           updated_at = excluded.updated_at`
      )
      .run(
        next.paneKey,
        next.unread ? 1 : 0,
        next.pinned ? 1 : 0,
        next.customAlias,
        next.lastCompletedAt,
        next.lastReadAt,
        next.lastPromptAt ?? null,
        next.latestReply ? JSON.stringify(next.latestReply) : null,
        next.updatedAt
      );

    return next;
  }

  public markAllRead(hostId?: string): number {
    const now = Date.now();
    if (hostId) {
      const res = this.db
        .prepare(
          'UPDATE pane_state SET unread = 0, last_read_at = ?, updated_at = ? WHERE unread = 1 AND pane_key LIKE ?'
        )
        .run(now, now, `${hostId}::%`);
      return res.changes;
    }
    const res = this.db
      .prepare('UPDATE pane_state SET unread = 0, last_read_at = ?, updated_at = ? WHERE unread = 1')
      .run(now, now);
    return res.changes;
  }

  public deletePaneState(paneKey: string): void {
    this.db.prepare('DELETE FROM pane_state WHERE pane_key = ?').run(paneKey);
  }

  // ---- Settings ----

  public getSettings(): AppSettings {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(SETTINGS_ROW_KEY) as { value: string } | undefined;
    if (!row) return { ...this.defaultSettings };

    try {
      const parsed = JSON.parse(row.value) as Partial<AppSettings>;
      return {
        ...this.defaultSettings,
        ...parsed,
        webhookEvents: Array.isArray(parsed.webhookEvents)
          ? parsed.webhookEvents.filter(
              (ev): ev is 'needs_attention' | 'completed' =>
                ev === 'needs_attention' || ev === 'completed'
            )
          : this.defaultSettings.webhookEvents,
      };
    } catch {
      return { ...this.defaultSettings };
    }
  }

  public updateSettings(patch: Partial<AppSettings>): AppSettings {
    const current = this.getSettings();
    const next: AppSettings = {
      ...current,
      ...patch,
      pollIntervalMs: Math.max(
        500,
        Math.min(60_000, Math.round(patch.pollIntervalMs ?? current.pollIntervalMs))
      ),
      silenceThresholdMs: Math.max(
        1000,
        Math.min(300_000, Math.round(patch.silenceThresholdMs ?? current.silenceThresholdMs))
      ),
      autoMarkReadDelayMs: Math.max(
        0,
        Math.min(30_000, Math.round(patch.autoMarkReadDelayMs ?? current.autoMarkReadDelayMs))
      ),
    };

    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(SETTINGS_ROW_KEY, JSON.stringify(next));

    return next;
  }

  public close(): void {
    this.db.close();
  }
}
