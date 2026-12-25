import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseAgyTranscriptTurns,
  readAgyTranscriptTail,
  resolveAgyTranscriptFile,
} from '../enrichment/agy-enricher.js';
import {
  AntigravityAppMonitor,
  isAntigravityAppLanguageServerArgs,
  isAntigravityAppPaneId,
  makeAntigravityAppPaneId,
  parseAntigravityAnnotationPbtxt,
  parseAntigravityAppPaneId,
  parseAntigravityWorkspacePath,
} from '../enrichment/antigravity-app.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createAppSummaryDb(baseDir: string): Database.Database {
  const dbPath = path.join(baseDir, 'conversation_summaries.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0,
      last_user_input_time TEXT NOT NULL DEFAULT '',
      app_data_dir TEXT NOT NULL DEFAULT ''
    );
    CREATE VIRTUAL TABLE conversations_fts USING fts5(
      conversation_id UNINDEXED,
      chunk_index UNINDEXED,
      archived UNINDEXED,
      title,
      workspace,
      project
    );
  `);
  return db;
}

interface SeedSummaryRow {
  conversationId: string;
  title?: string;
  preview?: string;
  stepCount?: number;
  lastModifiedTime?: string;
  workspaceUris?: string;
  status?: string;
  source?: string;
  projectId?: string;
  agentName?: string;
  parentConversationId?: string;
  nestingDepth?: number;
  notFullyIdle?: number;
  killed?: number;
  lastUserInputTime?: string;
  appDataDir?: string;
}

function insertSummaryRow(db: Database.Database, row: SeedSummaryRow): void {
  db.prepare(
    `INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, source, project_id, agent_name,
      parent_conversation_id, nesting_depth, not_fully_idle, killed,
      last_user_input_time, app_data_dir
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    row.conversationId,
    row.title ?? '',
    row.preview ?? '',
    row.stepCount ?? 10,
    row.lastModifiedTime ?? '2026-12-24 07:10:43.667094029+00:00',
    row.workspaceUris ?? '["file:///home/dev/projects/rss2027"]',
    row.status ?? 'CASCADE_RUN_STATUS_IDLE',
    row.source ?? '',
    row.projectId ?? 'proj-uuid-1',
    row.agentName ?? '',
    row.parentConversationId ?? '',
    row.nestingDepth ?? 0,
    row.notFullyIdle ?? 0,
    row.killed ?? 0,
    row.lastUserInputTime ?? '2026-12-24 07:10:20.067728008+00:00',
    row.appDataDir ?? 'antigravity'
  );
}

function insertFtsMetaRow(
  db: Database.Database,
  opts: {
    conversationId: string;
    chunkIndex?: number;
    archived?: number;
    title?: string;
    workspace?: string;
    project?: string;
  }
): void {
  db.prepare(
    `INSERT INTO conversations_fts (conversation_id, chunk_index, archived, title, workspace, project)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    opts.conversationId,
    opts.chunkIndex ?? -1,
    opts.archived ?? 0,
    opts.title ?? '',
    opts.workspace ?? '',
    opts.project ?? ''
  );
}

function touchConvDb(baseDir: string, conversationId: string): void {
  const dir = path.join(baseDir, 'conversations');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${conversationId}.db`), 'placeholder');
}

function writeTranscriptFiles(
  baseDir: string,
  conversationId: string,
  files: { full?: string; compact?: string }
): string {
  const logsDir = path.join(baseDir, 'brain', conversationId, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  if (files.full !== undefined) {
    fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), files.full, 'utf8');
  }
  if (files.compact !== undefined) {
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), files.compact, 'utf8');
  }
  return logsDir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
});

describe('Antigravity App Read-Only Discovery & Transcript Driver', () => {
  it('handles paneId helpers, workspace URI decoding, and language_server arg matching cleanly', () => {
    const cid = 'b7346073-8e0c-44d6-8ef9-0bae3641c017';
    const paneId = makeAntigravityAppPaneId(cid);
    expect(paneId).toBe(`agyapp:${cid}`);
    expect(isAntigravityAppPaneId(paneId)).toBe(true);
    expect(isAntigravityAppPaneId('feishu:abc')).toBe(false);
    expect(parseAntigravityAppPaneId(paneId)).toEqual({ conversationId: cid });
    expect(parseAntigravityAppPaneId('agyapp:../escape')).toBeNull();

    expect(parseAntigravityWorkspacePath('["file:///home/yy/Documents/Papers/rss2027"]')).toBe(
      '/home/yy/Documents/Papers/rss2027'
    );
    expect(parseAntigravityWorkspacePath('["file:///home/yy/My%20Papers/%E8%AE%BA%E6%96%87"]')).toBe(
      '/home/yy/My Papers/论文'
    );
    expect(parseAntigravityWorkspacePath('')).toBe('');

    expect(
      isAntigravityAppLanguageServerArgs([
        '/home/yy/Programs/Antigravity/resources/bin/language_server',
        '--standalone',
        '--app_data_dir',
        'antigravity',
      ])
    ).toBe(true);
    expect(
      isAntigravityAppLanguageServerArgs([
        '/usr/bin/language_server_linux_x64',
        '--app_data_dir=antigravity',
      ])
    ).toBe(true);
    expect(
      isAntigravityAppLanguageServerArgs([
        '/home/yy/.local/bin/language_server',
        '--app_data_dir',
        'antigravity-cli',
      ])
    ).toBe(false);
    expect(
      isAntigravityAppLanguageServerArgs([
        '/bin/bash',
        '-c',
        'language_server --app_data_dir antigravity',
      ])
    ).toBe(false);
  });

  it('returns empty list and null transcript gracefully when DB does not exist', () => {
    const missingBase = makeTempDir('am-agyapp-missing-');
    const monitor = new AntigravityAppMonitor({
      baseDir: missingBase,
      procRoot: path.join(missingBase, 'no-proc'),
    });
    try {
      expect(monitor.isAvailable()).toBe(false);
      expect(monitor.listSessions()).toEqual([]);
      expect(monitor.getSession('b7346073-8e0c-44d6-8ef9-0bae3641c017')).toBeNull();
      expect(monitor.getTranscript('b7346073-8e0c-44d6-8ef9-0bae3641c017')).toBeNull();
    } finally {
      monitor.close();
    }
  });

  it('strictly filters native top-level App rows (excludes antigravity-cli, subagents, killed, and ghost rows without local artifacts) and counts subagents', () => {
    const baseDir = makeTempDir('am-agyapp-filter-');
    const db = createAppSummaryDb(baseDir);

    const appConv1 = '11111111-aaaa-4bbb-8ccc-000000000001';
    const appConv2 = '11111111-aaaa-4bbb-8ccc-000000000002';
    const cliMirrored = '22222222-aaaa-4bbb-8ccc-000000000003';
    const subagentLive = '33333333-aaaa-4bbb-8ccc-000000000004';
    const subagentKilled = '33333333-aaaa-4bbb-8ccc-000000000005';
    const killedTopLevel = '44444444-aaaa-4bbb-8ccc-000000000006';
    const ghostNoFiles = '55555555-aaaa-4bbb-8ccc-000000000007';

    // Valid native top-level App conversation #1 (with conversations/<id>.db)
    insertSummaryRow(db, {
      conversationId: appConv1,
      title: '实验管理',
      stepCount: 2723,
      lastModifiedTime: '2026-12-24 07:10:43.000+00:00',
      workspaceUris: '["file:///home/yy/Documents/Papers/rss2027"]',
      projectId: 'proj-rss',
      appDataDir: 'antigravity',
    });
    touchConvDb(baseDir, appConv1);

    // Valid native top-level App conversation #2 (with brain/<id> only, no conversations/<id>.db)
    insertSummaryRow(db, {
      conversationId: appConv2,
      title: 'Theme Fix',
      stepCount: 40,
      lastModifiedTime: '2026-12-20 12:00:00.000+00:00',
      workspaceUris: '',
      projectId: 'outside-of-project',
      appDataDir: 'antigravity',
    });
    fs.mkdirSync(path.join(baseDir, 'brain', appConv2), { recursive: true });

    // Mirrored CLI conversation (MUST be excluded even if files exist!)
    insertSummaryRow(db, {
      conversationId: cliMirrored,
      title: 'CLI Mirrored Session',
      appDataDir: 'antigravity-cli',
      source: 'CORTEX_TRAJECTORY_SOURCE_CLI',
    });
    touchConvDb(baseDir, cliMirrored);

    // Subagents of appConv1 (MUST be excluded as top-level, counted in subagentCount)
    insertSummaryRow(db, {
      conversationId: subagentLive,
      title: 'Worker 1',
      agentName: 'researcher',
      parentConversationId: appConv1,
      nestingDepth: 1,
      killed: 0,
      appDataDir: 'antigravity',
    });
    touchConvDb(baseDir, subagentLive);

    insertSummaryRow(db, {
      conversationId: subagentKilled,
      title: 'Worker 2',
      agentName: 'verifier',
      parentConversationId: appConv1,
      nestingDepth: 1,
      killed: 1,
      appDataDir: 'antigravity',
    });
    touchConvDb(baseDir, subagentKilled);

    // Killed top-level App conversation (MUST be excluded)
    insertSummaryRow(db, {
      conversationId: killedTopLevel,
      title: 'Deleted Conv',
      killed: 1,
      appDataDir: 'antigravity',
    });
    touchConvDb(baseDir, killedTopLevel);

    // Ghost row with neither conversations/<id>.db nor brain/<id> (MUST be excluded)
    insertSummaryRow(db, {
      conversationId: ghostNoFiles,
      title: 'Ghost Conv',
      appDataDir: 'antigravity',
    });

    db.close();

    const monitor = new AntigravityAppMonitor({
      baseDir,
      procRoot: path.join(baseDir, 'empty-proc'),
    });
    try {
      expect(monitor.isAvailable()).toBe(true);
      const sessions = monitor.listSessions();
      expect(sessions.map((s) => s.conversationId)).toEqual([appConv1, appConv2]);

      expect(sessions[0].paneId).toBe(`agyapp:${appConv1}`);
      expect(sessions[0].subagentCount).toBe(2);
      expect(sessions[0].activeSubagentCount).toBe(1);
      expect(sessions[0].meta.subagentCount).toBe(2);
      expect(sessions[0].meta.canSendInput).toBe(false);
      expect(sessions[0].workspacePath).toBe('/home/yy/Documents/Papers/rss2027');
      expect(sessions[0].groupName).toBe('rss2027');

      expect(sessions[1].workspacePath).toBe('');
      expect(sessions[1].groupName).toBe('default');

      // Subagent & CLI rows must also be rejected by getTranscript()
      expect(monitor.getTranscript(cliMirrored)).toBeNull();
      expect(monitor.getTranscript(subagentLive)).toBeNull();
      expect(monitor.getTranscript(killedTopLevel)).toBeNull();
      expect(monitor.getTranscript(ghostNoFiles)).toBeNull();
    } finally {
      monitor.close();
    }
  });

  it('deduplicates conversations via excludeConversationIds (case-insensitive)', () => {
    const baseDir = makeTempDir('am-agyapp-dedup-');
    const db = createAppSummaryDb(baseDir);

    const convA = 'aaaaaaaa-1111-4222-8333-000000000001';
    const convB = 'bbbbbbbb-1111-4222-8333-000000000002';

    insertSummaryRow(db, { conversationId: convA, title: 'Conv A' });
    insertSummaryRow(db, { conversationId: convB, title: 'Conv B' });
    db.close();

    touchConvDb(baseDir, convA);
    touchConvDb(baseDir, convB);

    const monitor = new AntigravityAppMonitor({
      baseDir,
      procRoot: path.join(baseDir, 'empty-proc'),
    });
    try {
      const excluded = new Set([convA.toUpperCase()]);
      const sessions = monitor.listSessions(excluded);
      expect(sessions.map((s) => s.conversationId)).toEqual([convB]);
      expect(monitor.getSession(convA, excluded)).toBeNull();
      expect(monitor.getSession(convB, excluded)?.conversationId).toBe(convB);
    } finally {
      monitor.close();
    }
  });

  it('extracts project name, workspace, and isArchivedInApp from conversations_fts (chunk_index = -1)', () => {
    const baseDir = makeTempDir('am-agyapp-fts-');
    const db = createAppSummaryDb(baseDir);

    const convActive = 'aaaa1111-0000-4000-8000-000000000001';
    const convArchived = 'aaaa2222-0000-4000-8000-000000000002';
    const convNoProject = 'aaaa3333-0000-4000-8000-000000000003';

    insertSummaryRow(db, {
      conversationId: convActive,
      title: 'Active Paper Work',
      lastModifiedTime: '2026-12-24 10:00:00+00:00',
      workspaceUris: '["file:///home/yy/Documents/Papers/rss2027"]',
    });
    insertSummaryRow(db, {
      conversationId: convArchived,
      title: 'Archived Review',
      lastModifiedTime: '2026-12-23 10:00:00+00:00',
      workspaceUris: '["file:///home/yy/Documents/Papers/rss2027_review"]',
    });
    insertSummaryRow(db, {
      conversationId: convNoProject,
      title: 'Outside Project',
      lastModifiedTime: '2026-12-22 10:00:00+00:00',
      workspaceUris: '',
      projectId: 'outside-of-project',
    });

    insertFtsMetaRow(db, {
      conversationId: convActive,
      chunkIndex: -1,
      archived: 0,
      project: 'rss2027',
      workspace: 'rss2027',
    });
    // Non-metadata chunk (chunk_index = 0) with different archived flag MUST be ignored
    insertFtsMetaRow(db, {
      conversationId: convActive,
      chunkIndex: 0,
      archived: 1,
      project: 'wrong-chunk',
      workspace: 'wrong-chunk',
    });
    insertFtsMetaRow(db, {
      conversationId: convArchived,
      chunkIndex: -1,
      archived: 1,
      project: 'rss2027_review',
      workspace: 'rss2027_review',
    });
    insertFtsMetaRow(db, {
      conversationId: convNoProject,
      chunkIndex: -1,
      archived: 0,
      project: '',
      workspace: '',
    });
    db.close();

    touchConvDb(baseDir, convActive);
    touchConvDb(baseDir, convArchived);
    touchConvDb(baseDir, convNoProject);

    const monitor = new AntigravityAppMonitor({
      baseDir,
      procRoot: path.join(baseDir, 'empty-proc'),
    });
    try {
      const sessions = monitor.listSessions();
      const byId = new Map(sessions.map((s) => [s.conversationId, s]));

      expect(byId.get(convActive)?.projectName).toBe('rss2027');
      expect(byId.get(convActive)?.isArchivedInApp).toBe(false);
      expect(byId.get(convActive)?.meta.projectName).toBe('rss2027');
      expect(byId.get(convActive)?.meta.isArchivedInApp).toBe(false);

      expect(byId.get(convArchived)?.projectName).toBe('rss2027_review');
      expect(byId.get(convArchived)?.isArchivedInApp).toBe(true);
      expect(byId.get(convArchived)?.meta.isArchivedInApp).toBe(true);

      expect(byId.get(convNoProject)?.projectName).toBeNull();
      expect(byId.get(convNoProject)?.isArchivedInApp).toBe(false);
      expect(byId.get(convNoProject)?.groupName).toBe('default');
    } finally {
      monitor.close();
    }
  });

  it('parses .pbtxt annotations (including escaped strings, booleans, and nanos timestamps) and caches by mtime+size', () => {
    const parsed1 = parseAntigravityAnnotationPbtxt(
      'title:"实验管理 \\"v2\\"" last_user_view_time:{seconds:1798165862 nanos:714000000} pinned:true marked_as_unread:true'
    );
    expect(parsed1).toEqual({
      title: '实验管理 "v2"',
      lastUserViewAt: 1798165862714,
      pinned: true,
      markedAsUnread: true,
    });

    // Verify protobuf octal UTF-8 escape decoding ("实验" = \345\256\236\351\252\214)
    const parsedOctal = parseAntigravityAnnotationPbtxt(
      'title:"\\345\\256\\236\\351\\252\\214" last_user_view_time:{seconds:1798025938} pinned:false'
    );
    expect(parsedOctal).toEqual({
      title: '实验',
      lastUserViewAt: 1798025938000,
      pinned: false,
      markedAsUnread: false,
    });

    // Verify mtime+size caching in AntigravityAppMonitor.readAnnotation
    const baseDir = makeTempDir('am-agyapp-pbtxt-cache-');
    const convId = 'b7346073-8e0c-44d6-8ef9-0bae3641c017';
    const annDir = path.join(baseDir, 'annotations');
    fs.mkdirSync(annDir, { recursive: true });
    const annPath = path.join(annDir, `${convId}.pbtxt`);
    fs.writeFileSync(
      annPath,
      'title:"Initial Title" last_user_view_time:{seconds:1798000000 nanos:500000000} pinned:false\n',
      'utf8'
    );

    const monitor = new AntigravityAppMonitor({
      baseDir,
      procRoot: path.join(baseDir, 'empty-proc'),
    });
    try {
      const readSpy = vi.spyOn(fs, 'readFileSync');

      const first = monitor.readAnnotation(convId);
      expect(first).toEqual({
        title: 'Initial Title',
        lastUserViewAt: 1798000000500,
        pinned: false,
        markedAsUnread: false,
      });
      expect(readSpy).toHaveBeenCalledTimes(1);

      // Second call with unchanged file must hit mtime+size cache (no extra readFileSync)
      const second = monitor.readAnnotation(convId);
      expect(second).toEqual(first);
      expect(readSpy).toHaveBeenCalledTimes(1);

      // Update file content & bump mtime -> cache invalidates and re-reads
      fs.writeFileSync(
        annPath,
        'title:"Renamed In App" last_user_view_time:{seconds:1798000123 nanos:250000000} pinned:true marked_as_unread:true\n',
        'utf8'
      );
      const bumped = new Date(Date.now() + 5000);
      fs.utimesSync(annPath, bumped, bumped);

      const third = monitor.readAnnotation(convId);
      expect(third).toEqual({
        title: 'Renamed In App',
        lastUserViewAt: 1798000123250,
        pinned: true,
        markedAsUnread: true,
      });
      expect(readSpy).toHaveBeenCalledTimes(2);
    } finally {
      monitor.close();
    }
  });

  it('deduplicates consecutive USER_INPUT entries with same step_index and prefers transcript_full.jsonl over truncated transcript.jsonl', () => {
    // 1. Direct parser unit test: duplicate consecutive USER_INPUT sharing step_index 2721
    const duplicateJsonl = [
      JSON.stringify({
        step_index: 2718,
        type: 'USER_INPUT',
        created_at: '2026-12-24T06:38:00Z',
        content: '<USER_REQUEST>\n第一轮问题\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2720,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T06:38:41Z',
        model: 'gemini-4-neon-xhigh',
        content: '第一轮完整回答。',
      }),
      JSON.stringify({
        step_index: 2721,
        type: 'USER_INPUT',
        created_at: '2026-12-24T07:10:05Z',
        content: '<USER_REQUEST>\n初版输入（会被同一 step_index 更新）\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2721,
        type: 'USER_INPUT',
        created_at: '2026-12-24T07:10:20Z',
        content: '<USER_REQUEST>\n最终确认输入\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2722,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T07:10:25Z',
        model: 'gemini-4-neon-xhigh',
        thinking: 'Checking final telemetry numbers.',
        content: '第二轮完整回答。',
      }),
    ].join('\n');

    const parsed = parseAgyTranscriptTurns(duplicateJsonl, { isCurrentlyRunning: false });
    expect(parsed.totalTurns).toBe(2);
    expect(parsed.turns).toHaveLength(2);
    expect(parsed.turns[0].userPrompt).toBe('第一轮问题');
    expect(parsed.turns[0].assistantReply).toBe('第一轮完整回答。');
    expect(parsed.turns[1].stepIndex).toBe(2721);
    expect(parsed.turns[1].userPrompt).toBe('最终确认输入');
    expect(parsed.turns[1].createdAt).toBe(Date.parse('2026-12-24T07:10:20Z'));
    expect(parsed.turns[1].assistantReply).toBe('第二轮完整回答。');
    expect(parsed.model).toBe('gemini-4-neon-xhigh');

    // Consecutive USER_INPUT with DIFFERENT step_index must NOT be collapsed
    const distinctJsonl = [
      JSON.stringify({
        step_index: 10,
        type: 'USER_INPUT',
        created_at: '2026-12-24T07:00:00Z',
        content: '<USER_REQUEST>\n第一个问题\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 11,
        type: 'USER_INPUT',
        created_at: '2026-12-24T07:01:00Z',
        content: '<USER_REQUEST>\n第二个问题\n</USER_REQUEST>',
      }),
    ].join('\n');
    const parsedDistinct = parseAgyTranscriptTurns(distinctJsonl);
    expect(parsedDistinct.totalTurns).toBe(2);

    // 2. End-to-end AntigravityAppMonitor.getTranscript():
    //    prefers untruncated transcript_full.jsonl over truncated transcript.jsonl,
    //    and falls back cleanly to transcript.jsonl when transcript_full.jsonl is absent.
    const baseDir = makeTempDir('am-agyapp-transcript-');
    const db = createAppSummaryDb(baseDir);

    const convBoth = 'cccc1111-0000-4000-8000-000000000001';
    const convCompactOnly = 'cccc2222-0000-4000-8000-000000000002';

    insertSummaryRow(db, {
      conversationId: convBoth,
      title: 'Full Preferred Conv',
      workspaceUris: '["file:///home/yy/Documents/Papers/rss2027"]',
    });
    insertSummaryRow(db, {
      conversationId: convCompactOnly,
      title: 'Compact Fallback Conv',
      workspaceUris: '["file:///home/yy/Documents/Papers/rss2027"]',
    });
    insertFtsMetaRow(db, {
      conversationId: convBoth,
      chunkIndex: -1,
      archived: 0,
      project: 'rss2027',
    });
    db.close();

    const longFullReply = `FULL_REPLY_START ${'A'.repeat(3500)} FULL_REPLY_END`;
    const truncatedCompactReply = `TRUNCATED_COMPACT_REPLY ${'A'.repeat(200)}...`;

    const logsBoth = writeTranscriptFiles(baseDir, convBoth, {
      full:
        [
          JSON.stringify({
            step_index: 100,
            type: 'USER_INPUT',
            created_at: '2026-12-24T08:00:00Z',
            content: '<USER_REQUEST>\nInitial draft\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 100,
            type: 'USER_INPUT',
            created_at: '2026-12-24T08:00:15Z',
            content: '<USER_REQUEST>\n请输出完整实验报告\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 101,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-24T08:00:30Z',
            model: 'gemini-4-neon-xhigh',
            content: longFullReply,
          }),
        ].join('\n') + '\n',
      compact:
        [
          JSON.stringify({
            step_index: 100,
            type: 'USER_INPUT',
            created_at: '2026-12-24T08:00:15Z',
            content: '<USER_REQUEST>\n请输出完整实验报告\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 101,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-24T08:00:30Z',
            model: 'gemini-4-neon-xhigh',
            truncated_fields: ['content'],
            content: truncatedCompactReply,
          }),
        ].join('\n') + '\n',
    });

    expect(path.basename(resolveAgyTranscriptFile(logsBoth)!)).toBe('transcript_full.jsonl');

    writeTranscriptFiles(baseDir, convCompactOnly, {
      compact:
        [
          JSON.stringify({
            step_index: 1,
            type: 'USER_INPUT',
            created_at: '2026-12-24T09:00:00Z',
            content: '<USER_REQUEST>\n仅 compact 日志的提问\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 2,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-24T09:00:05Z',
            model: 'gemini-4-neon-high',
            content: '来自 transcript.jsonl 的回复',
          }),
        ].join('\n') + '\n',
    });

    const monitor = new AntigravityAppMonitor({
      baseDir,
      procRoot: path.join(baseDir, 'empty-proc'),
    });
    try {
      const fullRes = monitor.getTranscript(convBoth, { paneKey: `local::agyapp:${convBoth}` });
      expect(fullRes).not.toBeNull();
      expect(fullRes!.canSendInput).toBe(false);
      expect(fullRes!.antigravityAppMeta.canSendInput).toBe(false);
      expect(fullRes!.transcriptSource).toBe('agy');
      expect(fullRes!.totalTurns).toBe(1);
      expect(fullRes!.turns[0].userPrompt).toBe('请输出完整实验报告');
      expect(fullRes!.turns[0].assistantReply).toBe(longFullReply);
      expect(fullRes!.model).toBe('gemini-4-neon-xhigh');
      expect(fullRes!.cwd).toBe('/home/yy/Documents/Papers/rss2027');
      expect(fullRes!.antigravityAppMeta.projectName).toBe('rss2027');

      const fallbackRes = monitor.getTranscript(convCompactOnly);
      expect(fallbackRes).not.toBeNull();
      expect(fallbackRes!.canSendInput).toBe(false);
      expect(fallbackRes!.turns).toHaveLength(1);
      expect(fallbackRes!.turns[0].assistantReply).toBe('来自 transcript.jsonl 的回复');
      expect(fallbackRes!.model).toBe('gemini-4-neon-high');

      // Verify bounded tail window sets truncatedByBytes cleanly on oversized files
      const smallTail = readAgyTranscriptTail(baseDir, convBoth, 512);
      expect(smallTail).not.toBeNull();
      expect(smallTail!.truncatedByBytes).toBe(true);
    } finally {
      monitor.close();
    }
  });

  it('scans /proc for running Antigravity App language_server and open presence/*.lock FDs with 1.5s cache', () => {
    const baseDir = makeTempDir('am-agyapp-proc-');
    const procRoot = makeTempDir('am-agyapp-fake-proc-');
    const db = createAppSummaryDb(baseDir);

    const openConv = 'b7346073-8e0c-44d6-8ef9-0bae3641c017';
    const closedConv = '640bd1c4-4a26-41b0-b96f-9dc2614f1f69';

    insertSummaryRow(db, {
      conversationId: openConv,
      title: '实验管理',
      lastModifiedTime: '2026-12-23 07:00:00+00:00',
    });
    insertSummaryRow(db, {
      conversationId: closedConv,
      title: 'Paper Review',
      lastModifiedTime: '2026-12-24 07:00:00+00:00',
    });
    db.close();

    touchConvDb(baseDir, openConv);
    touchConvDb(baseDir, closedConv);

    const presenceDir = path.join(baseDir, 'presence');
    fs.mkdirSync(presenceDir, { recursive: true });
    const lockFile = path.join(presenceDir, `${openConv}.lock`);
    fs.writeFileSync(lockFile, '');

    // Fake App language_server PID 1483 holding lock FD
    const appProcDir = path.join(procRoot, '1483');
    const appFdDir = path.join(appProcDir, 'fd');
    fs.mkdirSync(appFdDir, { recursive: true });
    fs.writeFileSync(
      path.join(appProcDir, 'cmdline'),
      [
        '/home/yy/Programs/Antigravity/resources/bin/language_server',
        '--standalone',
        '--override_ide_name',
        'antigravity',
        '--app_data_dir',
        'antigravity',
      ].join('\0') + '\0'
    );
    fs.symlinkSync(lockFile, path.join(appFdDir, '144'));

    // Fake CLI language_server PID 2001 (MUST be ignored!)
    const cliProcDir = path.join(procRoot, '2001');
    const cliFdDir = path.join(cliProcDir, 'fd');
    fs.mkdirSync(cliFdDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliProcDir, 'cmdline'),
      [
        '/home/yy/.local/bin/language_server',
        '--app_data_dir',
        'antigravity-cli',
      ].join('\0') + '\0'
    );
    fs.symlinkSync(
      path.join(presenceDir, `${closedConv}.lock`),
      path.join(cliFdDir, '50')
    );

    let fakeNow = 10_000;
    const monitor = new AntigravityAppMonitor({
      baseDir,
      procRoot,
      procScanCacheMs: 1500,
      now: () => fakeNow,
    });
    try {
      const sessions1 = monitor.listSessions();
      // openConv is floated above closedConv because isOpenInApp === true
      expect(sessions1.map((s) => s.conversationId)).toEqual([openConv, closedConv]);
      expect(sessions1[0].isAppRunning).toBe(true);
      expect(sessions1[0].isOpenInApp).toBe(true);
      expect(sessions1[0].languageServerPid).toBe(1483);
      expect(sessions1[0].meta.isAppRunning).toBe(true);
      expect(sessions1[0].meta.isOpenInApp).toBe(true);

      expect(sessions1[1].isAppRunning).toBe(true);
      expect(sessions1[1].isOpenInApp).toBe(false);

      // Remove lock symlink, advance clock by only 500ms (< 1500ms cache TTL) -> still cached true
      fs.unlinkSync(path.join(appFdDir, '144'));
      fakeNow += 500;
      const stateCached = monitor.scanAppPresence();
      expect(stateCached.isAppRunning).toBe(true);
      expect(stateCached.openConversationIds.has(openConv)).toBe(true);

      // Advance past 1500ms TTL -> rescans and observes lock closed
      fakeNow += 1200;
      const stateRefreshed = monitor.scanAppPresence();
      expect(stateRefreshed.isAppRunning).toBe(true);
      expect(stateRefreshed.openConversationIds.has(openConv)).toBe(false);
    } finally {
      monitor.close();
    }
  });

  it('gracefully degrades on corrupt DB, unreadable /proc/<pid>/fd (EACCES), and missing transcript files', () => {
    const baseDir = makeTempDir('am-agyapp-resilient-');
    const procRoot = makeTempDir('am-agyapp-proc-eacces-');

    // 1. Corrupt DB file should not throw or crash
    fs.writeFileSync(path.join(baseDir, 'conversation_summaries.db'), 'not-a-valid-sqlite-db');
    let fakeNow = 50_000;
    const corruptMonitor = new AntigravityAppMonitor({
      baseDir,
      procRoot,
      now: () => fakeNow,
    });
    try {
      expect(corruptMonitor.listSessions()).toEqual([]);
      expect(corruptMonitor.getTranscript('b7346073-8e0c-44d6-8ef9-0bae3641c017')).toBeNull();
    } finally {
      corruptMonitor.close();
    }

    // 2. Replace with valid DB containing a conversation with NO transcript files yet
    fs.unlinkSync(path.join(baseDir, 'conversation_summaries.db'));
    const db = createAppSummaryDb(baseDir);
    const noLogConv = 'dddd1111-0000-4000-8000-000000000001';
    insertSummaryRow(db, {
      conversationId: noLogConv,
      title: 'Brand New App Chat',
      workspaceUris: '["file:///home/yy/workspace/new-proj"]',
    });
    db.close();
    touchConvDb(baseDir, noLogConv);

    // Fake running language_server whose /proc/<pid>/fd fails with EACCES
    const appProcDir = path.join(procRoot, '4242');
    const appFdDir = path.join(appProcDir, 'fd');
    fs.mkdirSync(appFdDir, { recursive: true });
    fs.writeFileSync(
      path.join(appProcDir, 'cmdline'),
      ['/opt/antigravity/language_server', '--app_data_dir', 'antigravity'].join('\0') + '\0'
    );

    const origReaddirSync = fs.readdirSync.bind(fs);
    vi.spyOn(fs, 'readdirSync').mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (String(p) === appFdDir) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return origReaddirSync(p, opts as never);
    }) as typeof fs.readdirSync);

    const monitor = new AntigravityAppMonitor({
      baseDir,
      procRoot,
      now: () => fakeNow,
    });
    try {
      const sessions = monitor.listSessions();
      expect(sessions).toHaveLength(1);
      expect(sessions[0].isAppRunning).toBe(true);
      expect(sessions[0].isOpenInApp).toBe(false);
      expect(sessions[0].latestPrompt).toBeNull();
      expect(sessions[0].hasReplyForLatestPrompt).toBe(true);
      expect(sessions[0].currentProgress).toBeNull();

      const transcript = monitor.getTranscript(noLogConv);
      expect(transcript).not.toBeNull();
      expect(transcript!.transcriptSource).toBe('none');
      expect(transcript!.turns).toEqual([]);
      expect(transcript!.totalTurns).toBe(0);
      expect(transcript!.truncated).toBe(false);
      expect(transcript!.canSendInput).toBe(false);
      expect(transcript!.antigravityAppMeta.isAppRunning).toBe(true);
      expect(transcript!.antigravityAppMeta.isOpenInApp).toBe(false);
    } finally {
      monitor.close();
    }
  });

  it('sets hasReplyForLatestPrompt=true and currentProgress=null for idle/archived sessions without transcript, while keeping running sessions pending', () => {
    const baseDir = makeTempDir('am-agyapp-idle-no-transcript-');
    const db = createAppSummaryDb(baseDir);

    const idleNoLog = 'eeee1111-0000-4000-8000-000000000001';
    const archivedNoLog = 'eeee2222-0000-4000-8000-000000000002';
    const runningNoLog = 'eeee3333-0000-4000-8000-000000000003';

    insertSummaryRow(db, {
      conversationId: idleNoLog,
      title: 'Idle Without Transcript',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastModifiedTime: '2026-12-20 10:00:00+00:00',
    });
    insertSummaryRow(db, {
      conversationId: archivedNoLog,
      title: 'Archived Without Transcript',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastModifiedTime: '2026-12-10 10:00:00+00:00',
    });
    insertSummaryRow(db, {
      conversationId: runningNoLog,
      title: 'Running Without Transcript',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      lastModifiedTime: '2026-12-24 10:00:00+00:00',
    });
    insertFtsMetaRow(db, {
      conversationId: archivedNoLog,
      chunkIndex: -1,
      archived: 1,
      project: 'old-proj',
    });
    db.close();

    touchConvDb(baseDir, idleNoLog);
    touchConvDb(baseDir, archivedNoLog);
    touchConvDb(baseDir, runningNoLog);

    const monitor = new AntigravityAppMonitor({
      baseDir,
      procRoot: path.join(baseDir, 'empty-proc'),
    });
    try {
      const sessions = monitor.listSessions();
      const byId = new Map(sessions.map((s) => [s.conversationId, s]));

      const idle = byId.get(idleNoLog)!;
      expect(idle.isRunning).toBe(false);
      expect(idle.latestPrompt).toBeNull();
      expect(idle.hasReplyForLatestPrompt).toBe(true);
      expect(idle.currentProgress).toBeNull();

      const archived = byId.get(archivedNoLog)!;
      expect(archived.isRunning).toBe(false);
      expect(archived.isArchivedInApp).toBe(true);
      expect(archived.latestPrompt).toBeNull();
      expect(archived.hasReplyForLatestPrompt).toBe(true);
      expect(archived.currentProgress).toBeNull();

      const running = byId.get(runningNoLog)!;
      expect(running.isRunning).toBe(true);
      expect(running.hasReplyForLatestPrompt).toBe(false);
    } finally {
      monitor.close();
    }
  });

  it('does NOT collapse a USER_INPUT sharing step_index when the previous turn already has tool steps or a reply', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 50,
        type: 'USER_INPUT',
        created_at: '2026-12-24T10:00:00Z',
        content: '<USER_REQUEST>\nFirst turn\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 51,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T10:00:05Z',
        content: 'First answer',
      }),
      JSON.stringify({
        step_index: 50,
        type: 'USER_INPUT',
        created_at: '2026-12-24T10:01:00Z',
        content: '<USER_REQUEST>\nReused step index after reply\n</USER_REQUEST>',
      }),
    ].join('\n');

    const parsed = parseAgyTranscriptTurns(jsonl);
    expect(parsed.totalTurns).toBe(2);
    expect(parsed.turns[0].userPrompt).toBe('First turn');
    expect(parsed.turns[0].assistantReply).toBe('First answer');
    expect(parsed.turns[1].userPrompt).toBe('Reused step index after reply');
  });

  it('does NOT keep stale IDLE App conversations stuck in monitoring (3h-old unfinished 3/4 checklist + idle subagent + fired 35s timer, or 20d-old Wait-cancelled 1m schedule)', () => {
    const baseDir = makeTempDir('am-agyapp-stale-mon-');
    const procRoot = makeTempDir('am-agyapp-stale-proc-');
    const db = createAppSummaryDb(baseDir);

    const nowMs = Date.parse('2026-12-25T09:30:00.000Z');
    const threeHoursAgoIso = new Date(nowMs - 3 * 60 * 60 * 1000).toISOString();
    const fiveDaysAgoIso = new Date(nowMs - 5 * 24 * 60 * 60 * 1000).toISOString();
    const twentyDaysAgoIso = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString();

    const themeConvId = '7ab2fcda-7169-4f39-a740-7b64f38bf89a';
    const themeSubagentId = '1c5c2dea-b0a1-4494-b210-95fc19000dd6';
    const paperConvId = 'b6eebb91-9673-4164-a1f1-d78384ba3412';

    // Repro 1: 7ab2fcda ("Antigravity Theme Missing Issue") — IDLE, not_fully_idle=0, 3h ago, open in App,
    // 1 IDLE subagent from 5d ago, 5d-old fired 35s timer, 3h-old unfinished 3/4 steps + uncompleted GENERIC RUNNING run_command
    insertSummaryRow(db, {
      conversationId: themeConvId,
      title: 'Antigravity Theme Missing Issue',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      stepCount: 239,
      lastModifiedTime: threeHoursAgoIso,
      lastUserInputTime: threeHoursAgoIso,
      workspaceUris: '["file:///home/yy/workspace/theme"]',
    });
    insertSummaryRow(db, {
      conversationId: themeSubagentId,
      title: '',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      stepCount: 8,
      lastModifiedTime: fiveDaysAgoIso,
      parentConversationId: themeConvId,
      nestingDepth: 1,
      killed: 0,
    });

    // Repro 2: b6eebb91 ("写论文opus") — IDLE, not_fully_idle=0, 20d ago, NOT open in App,
    // GENERIC RUNNING run_command -> schedule(60s, TimerCondition) -> GENERIC DONE "Wait cancelled" -> SYSTEM_MESSAGE finished -> clean reply
    insertSummaryRow(db, {
      conversationId: paperConvId,
      title: '写论文opus',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      stepCount: 1191,
      lastModifiedTime: twentyDaysAgoIso,
      lastUserInputTime: twentyDaysAgoIso,
      workspaceUris: '["file:///home/yy/Documents/Papers/rss2027"]',
    });
    db.close();

    touchConvDb(baseDir, themeConvId);
    touchConvDb(baseDir, paperConvId);

    // Fake running Antigravity App language_server holding presence lock for themeConvId only
    const presenceDir = path.join(baseDir, 'presence');
    fs.mkdirSync(presenceDir, { recursive: true });
    const lockFile = path.join(presenceDir, `${themeConvId}.lock`);
    fs.writeFileSync(lockFile, '');
    const appProcDir = path.join(procRoot, '1483');
    const appFdDir = path.join(appProcDir, 'fd');
    fs.mkdirSync(appFdDir, { recursive: true });
    fs.writeFileSync(
      path.join(appProcDir, 'cmdline'),
      ['/home/yy/Programs/Antigravity/resources/bin/language_server', '--app_data_dir', 'antigravity'].join('\0') + '\0'
    );
    fs.symlinkSync(lockFile, path.join(appFdDir, '144'));

    writeTranscriptFiles(baseDir, themeConvId, {
      full:
        [
          JSON.stringify({
            step_index: 197,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: fiveDaysAgoIso,
            tool_calls: [
              {
                name: 'schedule',
                args: { DurationSeconds: 35, Prompt: 'Retry uploading spirit-dusk-theme.zip to Google Drive' },
              },
            ],
          }),
          JSON.stringify({
            step_index: 198,
            type: 'GENERIC',
            status: 'RUNNING',
            created_at: fiveDaysAgoIso,
            content: `Tool is running as a background task with task id: ${themeConvId}/task-198\nTask Description: Timer: 35s`,
          }),
          JSON.stringify({
            step_index: 200,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: fiveDaysAgoIso,
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${fiveDaysAgoIso} sender=${themeConvId}/task-198 content=Retry uploading`,
          }),
          JSON.stringify({
            step_index: 220,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: threeHoursAgoIso,
            content: '<USER_REQUEST>\n可以的帮我更新appimage吧\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 235,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: threeHoursAgoIso,
            tool_calls: [
              {
                name: 'update_steps',
                args: {
                  steps: [
                    { status: 'done', title: 'Download official Antigravity.AppImage v2.43.1' },
                    { status: 'done', title: 'Update AppArmor userns profile for AppImage' },
                    { status: 'done', title: 'Switch launcher config and disable legacy timer' },
                    { status: 'in_progress', title: 'Verify AppImage startup and built-in AutoUpdater' },
                  ],
                },
              },
              {
                name: 'run_command',
                args: { CommandLine: 'timeout 15s Antigravity.AppImage', toolSummary: 'Test AppImage launch' },
              },
            ],
          }),
          JSON.stringify({
            step_index: 237,
            type: 'GENERIC',
            status: 'RUNNING',
            created_at: threeHoursAgoIso,
            content: `Tool is running as a background task with task id: ${themeConvId}/task-237\nTask Description: timeout 15s Antigravity.AppImage`,
          }),
          JSON.stringify({
            step_index: 238,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: threeHoursAgoIso,
            content: '正在运行 15 秒实测以观察 AppImage 的内置 [AutoUpdater] 日志，马上反馈结果。',
          }),
        ].join('\n') + '\n',
    });

    writeTranscriptFiles(baseDir, paperConvId, {
      full:
        [
          JSON.stringify({
            step_index: 1182,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: twentyDaysAgoIso,
            content: '<USER_REQUEST>\n可以的按照你的方案修改\n</USER_REQUEST>',
          }),
          JSON.stringify({
            step_index: 1186,
            type: 'GENERIC',
            status: 'RUNNING',
            created_at: twentyDaysAgoIso,
            content: `Tool is running as a background task with task id: ${paperConvId}/task-1186\nTask Description: cd paper_stage1 && make pdf`,
          }),
          JSON.stringify({
            step_index: 1187,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: twentyDaysAgoIso,
            tool_calls: [
              {
                name: 'schedule',
                args: {
                  DurationSeconds: 60,
                  Prompt: 'compress done?',
                  TimerCondition: `${paperConvId}/task-1186`,
                },
              },
            ],
          }),
          JSON.stringify({
            step_index: 1188,
            type: 'GENERIC',
            status: 'DONE',
            created_at: twentyDaysAgoIso,
            content: `Wait cancelled (task ${paperConvId}/task-1186 has already finished).`,
          }),
          JSON.stringify({
            step_index: 1189,
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            created_at: twentyDaysAgoIso,
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${twentyDaysAgoIso} sender=${paperConvId}/task-1186 priority=MESSAGE_PRIORITY_HIGH content=Task id "${paperConvId}/task-1186" finished with result:\nCommand exited with code 0.`,
          }),
          JSON.stringify({
            step_index: 1190,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: twentyDaysAgoIso,
            content: '两处已按方案改好，重新编译后论文仍是 6 页。',
          }),
        ].join('\n') + '\n',
    });

    const monitor = new AntigravityAppMonitor({
      baseDir,
      procRoot,
      now: () => nowMs,
    });
    try {
      const sessions = monitor.listSessions();
      const byId = new Map(sessions.map((s) => [s.conversationId, s]));

      const theme = byId.get(themeConvId)!;
      expect(theme.isAppRunning).toBe(true);
      expect(theme.isOpenInApp).toBe(true);
      expect(theme.isRunning).toBe(false);
      expect(theme.isMonitoring).toBe(false);
      expect(theme.goalProgress).toBeNull();
      expect(theme.currentProgress).toBeNull();
      expect(theme.subagentCount).toBe(1);
      expect(theme.activeSubagentCount).toBe(1);

      const paper = byId.get(paperConvId)!;
      expect(paper.isOpenInApp).toBe(false);
      expect(paper.isRunning).toBe(false);
      expect(paper.isMonitoring).toBe(false);
      expect(paper.goalProgress).toBeNull();
      expect(paper.currentProgress).toBeNull();
    } finally {
      monitor.close();
    }
  });

  it('keeps genuinely running App cascades & live running subagents active while clearing stale states when App is verified closed', () => {
    const baseDir = makeTempDir('am-agyapp-live-vs-closed-');
    const procRootRunning = makeTempDir('am-agyapp-proc-up-');
    const procRootClosed = makeTempDir('am-agyapp-proc-down-');
    const db = createAppSummaryDb(baseDir);

    const nowMs = Date.parse('2026-12-25T10:00:00.000Z');
    const freshIso = new Date(nowMs - 2 * 60 * 1000).toISOString();
    const oldIso = new Date(nowMs - 5 * 24 * 60 * 60 * 1000).toISOString();

    const runningCascadeId = '11110000-aaaa-4bbb-8ccc-000000000001';
    const liveSubParentId = '11110000-aaaa-4bbb-8ccc-000000000002';
    const liveSubChildId = '11110000-aaaa-4bbb-8ccc-000000000003';
    const staleSubParentId = '11110000-aaaa-4bbb-8ccc-000000000004';
    const staleSubChildId = '11110000-aaaa-4bbb-8ccc-000000000005';

    insertSummaryRow(db, {
      conversationId: runningCascadeId,
      title: 'Live Cascade',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      lastModifiedTime: freshIso,
    });
    insertSummaryRow(db, {
      conversationId: liveSubParentId,
      title: 'Parent With Live Subagent',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastModifiedTime: freshIso,
    });
    insertSummaryRow(db, {
      conversationId: liveSubChildId,
      title: 'Live Worker',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      lastModifiedTime: '0001-01-01 00:00:00+00:00',
      parentConversationId: liveSubParentId,
      nestingDepth: 1,
      killed: 0,
    });
    insertSummaryRow(db, {
      conversationId: staleSubParentId,
      title: 'Parent With Stale Crashed Subagent',
      status: 'CASCADE_RUN_STATUS_IDLE',
      notFullyIdle: 0,
      lastModifiedTime: oldIso,
    });
    insertSummaryRow(db, {
      conversationId: staleSubChildId,
      title: 'Stale Crashed Worker',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      notFullyIdle: 1,
      lastModifiedTime: oldIso,
      parentConversationId: staleSubParentId,
      nestingDepth: 1,
      killed: 0,
    });
    db.close();

    touchConvDb(baseDir, runningCascadeId);
    touchConvDb(baseDir, liveSubParentId);
    touchConvDb(baseDir, staleSubParentId);

    // Running App proc root (contains Antigravity App language_server)
    fs.mkdirSync(path.join(procRootRunning, '1483', 'fd'), { recursive: true });
    fs.writeFileSync(
      path.join(procRootRunning, '1483', 'cmdline'),
      ['/opt/Antigravity/language_server', '--app_data_dir', 'antigravity'].join('\0') + '\0'
    );

    // Closed App proc root (contains numeric PID for unrelated CLI process, zero App language_server)
    fs.mkdirSync(path.join(procRootClosed, '2001'), { recursive: true });
    fs.writeFileSync(
      path.join(procRootClosed, '2001', 'cmdline'),
      ['/home/yy/.local/bin/language_server', '--app_data_dir', 'antigravity-cli'].join('\0') + '\0'
    );

    const monitorUp = new AntigravityAppMonitor({
      baseDir,
      procRoot: procRootRunning,
      now: () => nowMs,
    });
    try {
      const byId = new Map(monitorUp.listSessions().map((s) => [s.conversationId, s]));
      expect(byId.get(runningCascadeId)?.isRunning).toBe(true);
      expect(byId.get(runningCascadeId)?.isMonitoring).toBe(false);

      expect(byId.get(liveSubParentId)?.isRunning).toBe(false);
      expect(byId.get(liveSubParentId)?.isMonitoring).toBe(true);
      expect(byId.get(liveSubParentId)?.goalProgress?.active).toBe(true);
      expect(byId.get(liveSubParentId)?.goalProgress?.phaseLabel).toContain('子代理执行中');

      // 5-day-old crashed subagent row must NOT keep parent in monitoring
      expect(byId.get(staleSubParentId)?.isRunning).toBe(false);
      expect(byId.get(staleSubParentId)?.isMonitoring).toBe(false);
    } finally {
      monitorUp.close();
    }

    const monitorDown = new AntigravityAppMonitor({
      baseDir,
      procRoot: procRootClosed,
      now: () => nowMs,
    });
    try {
      const byId = new Map(monitorDown.listSessions().map((s) => [s.conversationId, s]));
      // Verified App closed -> neither stale cascade nor stale subagent stays active
      expect(byId.get(runningCascadeId)?.isAppRunning).toBe(false);
      expect(byId.get(runningCascadeId)?.isRunning).toBe(false);
      expect(byId.get(runningCascadeId)?.isMonitoring).toBe(false);
      expect(byId.get(liveSubParentId)?.isMonitoring).toBe(false);
    } finally {
      monitorDown.close();
    }
  });
});
