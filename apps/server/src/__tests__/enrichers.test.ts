import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AgyEnricher, estimateCronMaxIntervalMs, parseAgyTimestamp } from '../enrichment/agy-enricher.js';
import { detectAgent, extractConversationId } from '../enrichment/agent-detector.js';
import { ClaudeCodexEnricher } from '../enrichment/claude-codex-enricher.js';
import type { RawTmuxPane } from '../drivers/types.js';

describe('Native Agent Enrichers (Agy, Claude, Codex)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('parses nanosecond agy timestamps cleanly', () => {
    const ms = parseAgyTimestamp('2026-12-17 12:06:34.787197381+00:00');
    expect(ms).toBe(Date.parse('2026-12-17T12:06:34.787+00:00'));
    expect(parseAgyTimestamp('0001-01-01 00:00:00+00:00')).toBeNull();
  });

  it('enriches agy conversation from read-only SQLite DB + transcript_full.jsonl and detects ask_question', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-test-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const convId = '12345678-1234-1234-1234-1234567890ab';
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      convId,
      'Deploy Backend Service',
      'Checking deployment logs',
      'CASCADE_RUN_STATUS_IDLE',
      1,
      42,
      '2026-12-17 12:06:34.787197381+00:00',
      '2026-12-17 12:00:00.000+00:00'
    );
    db.close();

    const logsDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptLines = [
      JSON.stringify({
        step_index: 40,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T12:05:00.000Z',
        content: '## Summary\n- Built server package\n- All 20 tests pass',
      }),
      JSON.stringify({
        step_index: 41,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-17T12:06:00.000Z',
        content: 'Ready to deploy to staging?',
        tool_calls: [{ name: 'ask_question', arguments: JSON.stringify({ question: 'Deploy to staging now?' }) }],
      }),
    ];
    fs.writeFileSync(path.join(logsDir, 'transcript_full.jsonl'), transcriptLines.join('\n') + '\n');

    const enricher = new AgyEnricher(baseDir);
    try {
      const result = enricher.enrich(convId);
      expect(result).not.toBeNull();
      expect(result!.title).toBe('Deploy Backend Service');
      expect(result!.isRunning).toBe(false);
      expect(result!.stepCount).toBe(42);
      expect(result!.waitingForUser).toBe(true);
      expect(result!.promptHint).toBe('Deploy to staging now?');
      expect(result!.latestReply?.format).toBe('markdown');
      expect(result!.latestReply?.fullText).toContain('Ready to deploy to staging?');
    } finally {
      enricher.close();
    }
  });

  it('enriches Claude and Codex replies from their local JSONL session logs', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ext-enrich-'));
    dirs.push(root);

    const claudeDir = path.join(root, 'claude-projects');
    const projDir = path.join(claudeDir, '-home-dev-my-app');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'session-1.jsonl'),
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix bug' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-17T10:00:00.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'Fixed the race condition in [`worker.ts`](file:///home/dev/my-app/worker.ts#L42).' }],
          },
        }),
      ].join('\n') + '\n'
    );

    const codexDir = path.join(root, 'codex-sessions');
    const dayDir = path.join(codexDir, '2026', '12', '17');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.writeFileSync(
      path.join(dayDir, 'rollout-1.jsonl'),
      [
        JSON.stringify({
          timestamp: '2026-12-17T11:00:00.000Z',
          type: 'session_meta',
          payload: { cwd: '/home/dev/codex-repo' },
        }),
        JSON.stringify({
          timestamp: '2026-12-17T11:05:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Refactored SQLite queries with prepared statements.' }],
          },
        }),
      ].join('\n') + '\n'
    );

    const enricher = new ClaudeCodexEnricher({
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
    });

    const claude = enricher.enrichClaude('/home/dev/my-app');
    expect(claude?.latestReply?.format).toBe('markdown');
    expect(claude?.latestReply?.fullText).toContain('[`worker.ts`](file:///home/dev/my-app/worker.ts#L42)');
    expect(claude?.latestReply?.preview).toBe('Fixed the race condition in worker.ts.');
    expect(claude?.latestReply?.preview).not.toContain('file://');

    const codex = enricher.enrichCodex('/home/dev/codex-repo');
    expect(codex?.latestReply?.format).toBe('markdown');
    expect(codex?.latestReply?.fullText).toContain('Refactored SQLite queries');
  });

  it('extracts /goal steps checklist, schedule timer, and monitoring state from agy transcript', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-goal-test-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const convId = 'aaaaaaaa-1111-2222-3333-444444444444';
    const nowIso = new Date().toISOString();
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      convId,
      'Supervise G1 Training Goal',
      'Monitoring training',
      'CASCADE_RUN_STATUS_IDLE',
      1,
      58,
      nowIso,
      nowIso
    );
    db.close();

    const logsDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const lines = [
      JSON.stringify({
        step_index: 50,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: nowIso,
        content: '<USER_REQUEST>\n/goal 监督 g1 训练完成后自动复核指标并导出 ONNX\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 51,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: JSON.stringify([
                { status: 'done', title: '检查训练进程启动' },
                { status: 'done', title: '确认显存与步速正常' },
                { status: 'in_progress', title: '轮询等待训练收敛' },
                { status: 'pending', title: '导出并校验 ONNX 模型' },
              ]),
            },
          },
          {
            name: 'schedule',
            args: {
              DurationSeconds: '120',
              Prompt: '"Check training progress on g1"',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 52,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: nowIso,
        content: 'Tool is running as a background task',
      }),
      JSON.stringify({
        step_index: 53,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        content: '当前已迭代 1200/3000 步，继续等待 2 分钟后再次巡检。',
      }),
    ];
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), lines.join('\n') + '\n');

    const enricher = new AgyEnricher(baseDir);
    try {
      const res = enricher.enrich(convId);
      expect(res).not.toBeNull();
      expect(res!.isRunning).toBe(false);
      expect(res!.isMonitoring).toBe(true);
      expect(res!.goalProgress).not.toBeNull();
      expect(res!.goalProgress!.mode).toBe('goal');
      expect(res!.goalProgress!.active).toBe(true);
      expect(res!.goalProgress!.doneSteps).toBe(2);
      expect(res!.goalProgress!.totalSteps).toBe(4);
      expect(res!.goalProgress!.percent).toBe(50);
      expect(res!.goalProgress!.currentStep).toBe('轮询等待训练收敛');
      expect(res!.goalProgress!.scheduleInfo?.intervalText).toBe('每 2 分钟');
    } finally {
      enricher.close();
    }
  });

  it('does NOT classify a completed Swarm with unkilled parked workers and freshly touched members.json as monitoring', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-swarm-done-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const coordId = '6e81c48b-0966-4cc5-a684-ab08f2c52731';
    const worker1Id = '09d6461f-9a2f-4c0f-8bd6-2ce6651ff3fb';
    const worker2Id = 'dc63b609-acfe-4e25-ae13-1b30c9a85f6b';
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const oldIso = new Date(nowMs - 12 * 60 * 60 * 1000).toISOString();

    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run(coordId, 'Reading Go2 Terminal Content', 'Verified print', 'CASCADE_RUN_STATUS_IDLE', 0, 1274, nowIso, nowIso);
    insert.run(worker1Id, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 737, oldIso, '');
    insert.run(worker2Id, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 714, oldIso, '');
    db.close();

    const swarmDir = path.join(baseDir, 'brain', coordId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    // Exact go2:4.3 repro: workers stayed phase=RUNNING, killed=false and members.json was just touched!
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Go2 D435i Dual-Side Armor Bumper Shroud v27',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING', killed: false },
          'shroud-cad': { conversation_id: worker1Id, role: 'worker', phase: 'RUNNING', killed: false },
          verifier: { conversation_id: worker2Id, role: 'worker', phase: 'RUNNING', killed: false },
          monitor: { role: 'worker', phase: 'RUNNING', killed: false },
        },
      })
    );
    const boardPath = path.join(swarmDir, 'board.jsonl');
    fs.writeFileSync(
      boardPath,
      [
        JSON.stringify({ seq: 101, agent: 'verifier', text: '@coordinator [done] All checks passed' }),
        JSON.stringify({ seq: 102, agent: 'coordinator', text: '[done] v27 finalized' }),
      ].join('\n') + '\n'
    );

    const logsDir = path.join(baseDir, 'brain', coordId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1272, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: 'Check updated gcode.3mf' }),
        JSON.stringify({ step_index: 1273, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '100% pass, ready to print!' }),
      ].join('\n') + '\n'
    );

    const enricher = new AgyEnricher(baseDir);
    try {
      const res = enricher.enrich(coordId, nowMs);
      expect(res).not.toBeNull();
      expect(res!.isRunning).toBe(false);
      expect(res!.isMonitoring).toBe(false);
      expect(res!.goalProgress).toBeNull();
    } finally {
      enricher.close();
    }
  });

  it('does NOT flip a concluded Swarm back into monitoring when monitor wakes up and briefly sets not_fully_idle=1', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-swarm-nfi-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const coordId = 'ca5f18e3-e560-4a36-8879-dad68746a72a';
    const workerId = 'cd6945f2-1111-2222-3333-444444444444';
    const monitorId = '732f3bc1-1111-2222-3333-444444444444';
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    // Coordinator finished and is IDLE, but monitor woke up 20s later causing parent not_fully_idle=1
    insert.run(coordId, 'Add Android app for portal', '全部实现与独立验证均已完成', 'CASCADE_RUN_STATUS_IDLE', 1, 78, nowIso, nowIso);
    insert.run(workerId, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 113, nowIso, '');
    insert.run(monitorId, '', '', 'CASCADE_RUN_STATUS_RUNNING', 1, 101, nowIso, '');
    db.close();

    const swarmDir = path.join(baseDir, 'brain', coordId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Kata Portal Android',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING', killed: false },
          'portal-web': { conversation_id: workerId, role: 'worker', phase: 'RUNNING', killed: false },
          monitor: { conversation_id: monitorId, role: 'worker', phase: 'RUNNING', killed: false },
        },
      })
    );
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 14, agent: 'portal-web', text: '@coordinator [done] Final polish complete' }),
        JSON.stringify({ seq: 15, agent: 'coordinator', text: '[done] Kata Portal Android app complete' }),
      ].join('\n') + '\n'
    );

    const logsDir = path.join(baseDir, 'brain', coordId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 75, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: '开发 Android 客户端' }),
        JSON.stringify({ step_index: 77, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '全部实现与独立验证均已完成。' }),
      ].join('\n') + '\n'
    );

    const enricher = new AgyEnricher(baseDir);
    try {
      const res = enricher.enrich(coordId, nowMs);
      expect(res).not.toBeNull();
      expect(res!.isRunning).toBe(false);
      expect(res!.isMonitoring).toBe(false);
      expect(res!.goalProgress).toBeNull();
    } finally {
      enricher.close();
    }
  });

  it('does NOT classify a clean completed non-Swarm turn with transient not_fully_idle=1 lag as monitoring', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-clean-nfi-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const convId = '11112222-3333-4444-5555-666677778888';
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      convId,
      'Quick Fix',
      'Fixed',
      'CASCADE_RUN_STATUS_IDLE',
      1,
      12,
      nowIso,
      nowIso
    );
    db.close();

    const logsDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 10, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: '修复登录报错' }),
        JSON.stringify({ step_index: 11, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '已修复登录报错并通过测试。' }),
      ].join('\n') + '\n'
    );

    const enricher = new AgyEnricher(baseDir);
    try {
      const res = enricher.enrich(convId, nowMs);
      expect(res).not.toBeNull();
      expect(res!.isRunning).toBe(false);
      expect(res!.isMonitoring).toBe(false);
      expect(res!.hasReplyForLatestPrompt).toBe(true);
    } finally {
      enricher.close();
    }
  });

  it('classifies a genuinely active Swarm (working worker in DB) as monitoring with accurate worker counts', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-swarm-active-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const coordId = '88fd75fe-4f05-461b-b326-5987903041bf';
    const wActive1 = 'd62cc414-1591-4c91-bf4f-88a5e33fb754';
    const wActive2 = 'fae58d90-e3fe-462c-a748-76a626928553';
    const wParked = '3d487edc-dc26-4f65-9b89-b0d0af21b3fd';
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run(coordId, 'Dashboard Swarm', 'Working', 'CASCADE_RUN_STATUS_IDLE', 1, 483, nowIso, nowIso);
    insert.run(wActive1, '', '', 'CASCADE_RUN_STATUS_RUNNING', 1, 10, nowIso, '');
    insert.run(wActive2, '', '', 'CASCADE_RUN_STATUS_RUNNING', 1, 8, nowIso, '');
    insert.run(wParked, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 4, nowIso, '');
    db.close();

    const swarmDir = path.join(baseDir, 'brain', coordId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Active Upgrade Swarm',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING', killed: false },
          'backend-fixer': { conversation_id: wActive1, role: 'worker', phase: 'RUNNING', killed: false },
          'frontend-fixer': { conversation_id: wActive2, role: 'worker', phase: 'RUNNING', killed: false },
          'qa-verifier': { conversation_id: wParked, role: 'worker', phase: 'RUNNING', killed: false },
          'old-worker': { role: 'worker', phase: 'KILLED', killed: true },
        },
      })
    );
    fs.writeFileSync(
      path.join(swarmDir, 'board.jsonl'),
      JSON.stringify({ seq: 1, agent: 'coordinator', kind: 'brief', text: '@backend-fixer Fix bug' }) + '\n'
    );

    const enricher = new AgyEnricher(baseDir);
    try {
      const res = enricher.enrich(coordId, nowMs);
      expect(res).not.toBeNull();
      expect(res!.isRunning).toBe(false);
      expect(res!.isMonitoring).toBe(true);
      expect(res!.goalProgress).not.toBeNull();
      expect(res!.goalProgress!.mode).toBe('swarm');
      expect(res!.goalProgress!.active).toBe(true);
      expect(res!.goalProgress!.swarmInfo).toMatchObject({
        title: 'Active Upgrade Swarm',
        activeWorkers: 2,
        totalWorkers: 3,
        postCount: 1,
      });
    } finally {
      enricher.close();
    }
  });

  it('tracks latestPrompt, hasReplyForLatestPrompt=false, and live currentProgress when a new <USER_REQUEST> has only tool calls/thoughts, ignoring <SYSTEM_MESSAGE>', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-context-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const convId = '99999999-aaaa-bbbb-cccc-dddddddddddd';
    const nowIso = new Date().toISOString();
    db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      convId,
      'Card Context Extraction',
      'Working on new prompt',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      18,
      nowIso,
      nowIso
    );

    const logsDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');

    // Phase 1: Previous completed turn + new <USER_REQUEST> + system wrapper + only tool call (no reply yet!)
    const phase1Entries = [
      {
        step_index: 10,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: nowIso,
        content: '<USER_REQUEST>\n上一轮的旧问题\n</USER_REQUEST>',
      },
      {
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        content: '这是上一轮的旧回复，绝对不应该被当成新问题的答案。',
      },
      {
        step_index: 12,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: nowIso,
        content:
          '<USER_REQUEST>\n  帮我修复状态机\n  并补充单元测试  \n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-18T16:00:00+08:00.\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 13,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: nowIso,
        content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>[board] latest is #42</SYSTEM_MESSAGE>',
      },
      {
        step_index: 14,
        source: 'user',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: nowIso,
        content: '<SYSTEM_MESSAGE>\nBackground timer wakeup notification\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 15,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        thinking: 'Checking state machine transitions before editing.',
        tool_calls: [
          {
            name: 'run_command',
            args: {
              toolSummary: '"Unit test execution"',
              CommandLine: '"pnpm --filter @agent-monitor/server test"',
            },
          },
        ],
      },
    ];
    fs.writeFileSync(transcriptPath, phase1Entries.map((e) => JSON.stringify(e)).join('\n') + '\n');

    const enricher = new AgyEnricher(baseDir);
    try {
      const res1 = enricher.enrich(convId);
      expect(res1).not.toBeNull();
      expect(res1!.latestPrompt).toBe('帮我修复状态机 并补充单元测试');
      expect(res1!.hasReplyForLatestPrompt).toBe(false);
      expect(res1!.currentProgress).toBe('正在执行：Unit test execution');

      // Phase 2: Thought-only entry after new prompt (no tool_calls, no reply yet)
      const thoughtOnlyEntries = [
        ...phase1Entries.slice(0, 5),
        {
          step_index: 16,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          thinking: 'Analyzing edge cases in resolvePromptAndProgress.',
        },
      ];
      fs.writeFileSync(
        transcriptPath,
        thoughtOnlyEntries.map((e) => JSON.stringify(e)).join('\n') + '\n'
      );
      // Bump mtime/size cleanly for cache invalidation
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(transcriptPath, future, future);

      const resThought = enricher.enrich(convId);
      expect(resThought!.latestPrompt).toBe('帮我修复状态机 并补充单元测试');
      expect(resThought!.hasReplyForLatestPrompt).toBe(false);
      expect(resThought!.currentProgress).toBe('思考中：Analyzing edge cases in resolvePromptAndProgress.');

      // Phase 3: Assistant finally replies after the latest <USER_REQUEST> and turns IDLE
      db.prepare(
        `UPDATE conversation_summaries SET status = ?, not_fully_idle = 0, step_count = 20 WHERE conversation_id = ?`
      ).run('CASCADE_RUN_STATUS_IDLE', convId);

      const phase3Entries = [
        ...phase1Entries,
        {
          step_index: 17,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          content: '状态机已修复，新增 12 个单元测试全部通过。',
        },
      ];
      fs.writeFileSync(transcriptPath, phase3Entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
      const future2 = new Date(Date.now() + 4000);
      fs.utimesSync(transcriptPath, future2, future2);

      const res3 = enricher.enrich(convId);
      expect(res3).not.toBeNull();
      expect(res3!.latestPrompt).toBe('帮我修复状态机 并补充单元测试');
      expect(res3!.hasReplyForLatestPrompt).toBe(true);
      expect(res3!.latestReply?.fullText).toBe('状态机已修复，新增 12 个单元测试全部通过。');
      expect(res3!.currentProgress).toBeNull();
    } finally {
      enricher.close();
      db.close();
    }
  });

  it('extracts latestPrompt, hasReplyForLatestPrompt=false, and tool_use/function_call progress for Claude and Codex in-flight turns', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ext-inflight-'));
    dirs.push(root);

    const claudeDir = path.join(root, 'claude-projects');
    const projDir = path.join(claudeDir, '-home-dev-live-claude');
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'session-2.jsonl'),
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Old question' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:00.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Old answer' }] },
        }),
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: '<local-command-caveat>ignore me</local-command-caveat>' },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:01:30.000Z',
          message: { role: 'user', content: '优化 WebSocket 断线重连逻辑' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:02:00.000Z',
          message: {
            role: 'assistant',
            content: [
              {
                type: 'tool_use',
                name: 'Edit',
                input: { file_path: '/home/dev/live-claude/src/ws-client.ts' },
              },
            ],
          },
        }),
      ].join('\n') + '\n'
    );

    const codexDir = path.join(root, 'codex-sessions');
    const dayDir = path.join(codexDir, '2026', '12', '18');
    fs.mkdirSync(dayDir, { recursive: true });
    fs.writeFileSync(
      path.join(dayDir, 'rollout-2.jsonl'),
      [
        JSON.stringify({
          timestamp: '2026-12-18T11:00:00.000Z',
          type: 'session_meta',
          payload: { cwd: '/home/dev/live-codex' },
        }),
        JSON.stringify({
          timestamp: '2026-12-18T11:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '# AGENTS.md instructions for repo' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-18T11:01:00.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Previous codex reply' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-18T11:02:00.000Z',
          type: 'event_msg',
          payload: { type: 'user_message', message: '运行 cargo test 检查回归' },
        }),
        JSON.stringify({
          timestamp: '2026-12-18T11:02:05.000Z',
          type: 'response_item',
          payload: {
            type: 'function_call',
            name: 'shell',
            arguments: JSON.stringify({ command: 'cargo test --workspace' }),
          },
        }),
      ].join('\n') + '\n'
    );

    const enricher = new ClaudeCodexEnricher({
      claudeProjectsDir: claudeDir,
      codexSessionsDir: codexDir,
    });

    const claude = enricher.enrichClaude('/home/dev/live-claude');
    expect(claude).not.toBeNull();
    expect(claude!.latestPrompt).toBe('优化 WebSocket 断线重连逻辑');
    expect(claude!.lastPromptAtMs).toBe(Date.parse('2026-12-18T10:01:30.000Z'));
    expect(claude!.hasReplyForLatestPrompt).toBe(false);
    expect(claude!.currentProgress).toBe('正在修改 ws-client.ts');

    const codex = enricher.enrichCodex('/home/dev/live-codex');
    expect(codex).not.toBeNull();
    expect(codex!.latestPrompt).toBe('运行 cargo test 检查回归');
    expect(codex!.lastPromptAtMs).toBe(Date.parse('2026-12-18T11:02:00.000Z'));
    expect(codex!.hasReplyForLatestPrompt).toBe(false);
    expect(codex!.currentProgress).toBe('正在执行：cargo test --workspace');
  });

  it('extracts stable AgyEnricher lastPromptAtMs from real user prompt ignoring later system wakeups and tool ticks', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-prompt-ts-'));
    dirs.push(baseDir);
    const convId = '33333333-4444-5555-6666-777777777777';
    const logsDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const promptIso = '2026-12-24T08:15:10.000Z';
    const promptDbIso = '2026-12-24 08:15:10.420+00:00';
    const laterSystemIso = '2026-12-24T09:10:00.000Z';

    const db = new Database(path.join(baseDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        status TEXT,
        not_fully_idle INTEGER,
        step_count INTEGER,
        last_modified_time TEXT,
        last_user_input_time TEXT
      )
    `);
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      convId,
      'Goal Monitor Task',
      'preview',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      40,
      '2026-12-24 09:10:05.000+00:00',
      promptDbIso
    );

    const entries = [
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: promptIso,
        content: '<USER_REQUEST>\n帮我盯着训练曲线\n</USER_REQUEST>',
      },
      {
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: laterSystemIso,
        content: '<SYSTEM_MESSAGE>\nTimer check fired\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-24T09:10:05.000Z',
        thinking: 'Checking SwanLab metrics...',
      },
    ];
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    );

    const enricher = new AgyEnricher(baseDir);
    try {
      const res = enricher.enrich(convId);
      expect(res).not.toBeNull();
      expect(res!.latestPrompt).toBe('帮我盯着训练曲线');
      expect(res!.lastPromptAtMs).toBe(Date.parse('2026-12-24T08:15:10.420Z'));
      expect(res!.lastModifiedMs).toBe(Date.parse('2026-12-24T09:10:05.000Z'));
    } finally {
      enricher.close();
      db.close();
    }
  });

  it('sets dispatchedWorkInCurrentTurn=true when the latest turn dispatches Swarm/subagent/workflow/schedule/goal work and false for pure read-only Q&A turns', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-dispatch-'));
    dirs.push(baseDir);
    const convId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
    const logsDir = path.join(baseDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const db = new Database(path.join(baseDir, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        status TEXT,
        not_fully_idle INTEGER,
        step_count INTEGER,
        last_modified_time TEXT,
        last_user_input_time TEXT
      )
    `);
    db.prepare(
      `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      convId,
      'Token Usage Swarm',
      '收到！已并行启动 light-research',
      'CASCADE_RUN_STATUS_IDLE',
      1,
      50,
      nowIso,
      nowIso
    );

    const transcriptPath = path.join(logsDir, 'transcript_full.jsonl');
    let mtimeBumpSec = 1;
    const writeEntries = (entries: Array<Record<string, unknown>>) => {
      fs.writeFileSync(transcriptPath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
      const t = new Date(nowMs + mtimeBumpSec * 1000);
      mtimeBumpSec += 2;
      fs.utimesSync(transcriptPath, t, t);
    };

    const enricher = new AgyEnricher(baseDir);
    try {
      // 1. User sends new requirement inside active Swarm -> coordinator calls swarm(action:"add") and replies
      writeEntries([
        {
          step_index: 10,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: nowIso,
          content: '<USER_REQUEST>\n以及白色的token usage网页也可以参考3789和3800的白色风格改造下\n</USER_REQUEST>',
        },
        {
          step_index: 11,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          tool_calls: [
            {
              name: 'swarm',
              args: { action: '"add"', name: '"light-research"', brief: '"Extract white theme"' },
            },
          ],
        },
        {
          step_index: 12,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          content: '收到！已并行启动 light-research 提取白色风格规范。',
        },
      ]);
      const swarmAddRes = enricher.enrich(convId, nowMs);
      expect(swarmAddRes?.dispatchedWorkInCurrentTurn).toBe(true);
      expect(swarmAddRes?.hasReplyForLatestPrompt).toBe(true);

      // 2. Other work-dispatching tools: post_message, invoke_subagent, run_workflow, schedule, start_feishu_goal, send_message
      for (const toolCall of [
        { name: 'post_message', args: { text: '@worker-1 please also update light theme' } },
        { name: 'invoke_subagent', args: { prompt: 'Inspect light theme CSS' } },
        { name: 'run_workflow', args: { Description: 'Fan-out audit' } },
        { name: 'schedule', args: { DurationSeconds: '120', Prompt: '"Check build"' } },
        { name: 'start_feishu_goal', args: { title: 'Watch job' } },
        { name: 'send_message', args: { text: 'Update worker' } },
        {
          name: 'update_steps',
          args: {
            steps: JSON.stringify([
              { title: 'Step 1', status: 'done' },
              { title: 'Step 2', status: 'pending' },
            ]),
          },
        },
      ]) {
        writeEntries([
          {
            step_index: 20,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: nowIso,
            content: '<USER_REQUEST>\n顺便把这个也改下\n</USER_REQUEST>',
          },
          {
            step_index: 21,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: nowIso,
            tool_calls: [toolCall],
          },
          {
            step_index: 22,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: nowIso,
            content: '已安排执行。',
          },
        ]);
        const r = enricher.enrich(convId, nowMs);
        expect(r?.dispatchedWorkInCurrentTurn, `tool=${toolCall.name}`).toBe(true);
      }

      // 3. Earlier turn called swarm(add), but latest turn is a standalone Q&A ("4 cm 平底是什么意思")
      //    using only read-only tools (read_file, run_command, search_web, read_board, swarm status/models)
      writeEntries([
        {
          step_index: 30,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: nowIso,
          content: '<USER_REQUEST>\n/swarm 优化雷达护罩\n</USER_REQUEST>',
        },
        {
          step_index: 31,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'cad-worker', brief: 'Build v28' } }],
        },
        {
          step_index: 32,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: nowIso,
          content: '<USER_REQUEST>\n4 cm 平底是什么意思\n</USER_REQUEST>',
        },
        {
          step_index: 33,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          tool_calls: [
            { name: 'read_file', args: { Path: '/tmp/shroud.py' } },
            { name: 'run_command', args: { CommandLine: 'ls' } },
            { name: 'search_web', args: { query: 'flat bottom print' } },
            { name: 'read_board', args: { since: 1 } },
            { name: 'swarm', args: { action: 'status' } },
            { name: 'swarm', args: { action: '"models"' } },
            {
              name: 'update_steps',
              args: { steps: JSON.stringify([{ title: 'Done step', status: 'done' }]) },
            },
          ],
        },
        {
          step_index: 34,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          content: '4 cm 平底是指底面保留 4 cm 宽的平面支撑区，便于无支撑打印。',
        },
      ]);
      const qaWithToolsRes = enricher.enrich(convId, nowMs);
      expect(qaWithToolsRes?.latestPrompt).toBe('4 cm 平底是什么意思');
      expect(qaWithToolsRes?.dispatchedWorkInCurrentTurn).toBe(false);

      // 4. Direct reply with zero tool calls to "4 cm 平底是什么意思"
      writeEntries([
        {
          step_index: 40,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: nowIso,
          content: '<USER_REQUEST>\n4 cm 平底是什么意思\n</USER_REQUEST>',
        },
        {
          step_index: 41,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: nowIso,
          content: '4 cm 平底是指底面保留 4 cm 宽的平面支撑区。',
        },
      ]);
      const directQaRes = enricher.enrich(convId, nowMs);
      expect(directQaRes?.dispatchedWorkInCurrentTurn).toBe(false);
    } finally {
      enricher.close();
      db.close();
    }
  });

  it('keeps active 3h timer (from compact transcript fallback before follow-up Q&A and unrelated task completions) and long-running cron in monitoring even with a concluded Swarm', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-sched-followup-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const nowMs = Date.now();
    const timerCreatedIso = new Date(nowMs - 55 * 60 * 1000).toISOString();
    const followUpIso = new Date(nowMs - 10 * 60 * 1000).toISOString();
    const replyIso = new Date(nowMs - 2 * 60 * 1000).toISOString();
    const cronCreatedIso = new Date(nowMs - 20 * 60 * 60 * 1000).toISOString();

    const go2Id = '85f1004a-dac2-415c-8336-9a23ca9a949c';
    const g1CronId = '5696ec0c-139d-44ba-b45f-cb105ced7755';

    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run(go2Id, 'Robot Getup Failure Analysis', '已完成分析', 'CASCADE_RUN_STATUS_IDLE', 1, 6516, replyIso, followUpIso);
    insert.run(g1CronId, 'Mixed MoE CTS SMP', '巡检 #23', 'CASCADE_RUN_STATUS_IDLE', 1, 1487, replyIso, cronCreatedIso);
    db.close();

    // Case A: go2 skill moe — concluded old Swarm + 3h timer in compact transcript.jsonl BEFORE follow-up Q&A
    //         + unrelated run_command Task completion SYSTEM_MESSAGEs + huge transcript_full.jsonl tail!
    const go2SwarmDir = path.join(baseDir, 'brain', go2Id, '.system_generated', 'swarm');
    fs.mkdirSync(go2SwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(go2SwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Implement v0.3.post13 climb safety',
        members: {
          coordinator: { conversation_id: go2Id, role: 'coordinator', phase: 'RUNNING', killed: false },
          verifier: { role: 'worker', phase: 'RUNNING', killed: false },
        },
      })
    );
    fs.writeFileSync(
      path.join(go2SwarmDir, 'board.jsonl'),
      JSON.stringify({ seq: 60, agent: 'coordinator', text: '[done] v0.3.post13 launched' }) + '\n'
    );

    const go2LogsDir = path.join(baseDir, 'brain', go2Id, '.system_generated', 'logs');
    fs.mkdirSync(go2LogsDir, { recursive: true });
    const go2CompactEntries = [
      {
        step_index: 6432,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: timerCreatedIso,
        tool_calls: [
          {
            name: 'schedule',
            arguments: JSON.stringify({
              DurationSeconds: '10800',
              Prompt: 'Verify Track B (post18_skill5, GPU 2) finished model_5000.pt',
            }),
          },
        ],
      },
      {
        step_index: 6434,
        type: 'GENERIC',
        status: 'DONE',
        created_at: timerCreatedIso,
        content: `Tool is running as a background task with task id: ${go2Id}/task-6434\nTask Description: Timer: 3h, Prompt: Verify Track B`,
      },
      {
        step_index: 6440,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: followUpIso,
        content: '<USER_REQUEST>\n分析这次 MuJoCo 仿真测试中 post18 四专家表现\n</USER_REQUEST>',
      },
      {
        step_index: 6485,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: followUpIso,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${followUpIso} sender=${go2Id}/task-6485 priority=MESSAGE_PRIORITY_HIGH content=Task id "${go2Id}/task-6485" finished with result:\nDone`,
      },
      {
        step_index: 6515,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: replyIso,
        content: '已完成数据包解压、5 段逐帧碰撞/门控解析。',
      },
    ];
    fs.writeFileSync(
      path.join(go2LogsDir, 'transcript.jsonl'),
      go2CompactEntries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    );
    // Simulate >512KB of tool outputs in transcript_full.jsonl pushing the timer & USER_INPUT out of tail
    const bigToolPayload = 'x'.repeat(120 * 1024);
    const go2FullEntries = [
      ...go2CompactEntries.slice(0, 3),
      ...Array.from({ length: 6 }, (_, idx) => ({
        step_index: 6450 + idx,
        type: 'GENERIC',
        status: 'DONE',
        created_at: followUpIso,
        content: bigToolPayload,
      })),
      go2CompactEntries[4],
    ];
    fs.writeFileSync(
      path.join(go2LogsDir, 'transcript_full.jsonl'),
      go2FullEntries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    );

    // Case B: g1:1.1 — concluded Swarm + hourly cron > 90 entries ago (before last-80 tail slice) + 23 cron wakeups
    const g1SwarmDir = path.join(baseDir, 'brain', g1CronId, '.system_generated', 'swarm');
    fs.mkdirSync(g1SwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(g1SwarmDir, 'members.json'),
      JSON.stringify({
        title: 'SMP v1.1.5 Stand Split',
        members: {
          coordinator: { conversation_id: g1CronId, role: 'coordinator', phase: 'RUNNING', killed: false },
          monitor: { role: 'worker', phase: 'RUNNING', killed: false },
        },
      })
    );
    fs.writeFileSync(
      path.join(g1SwarmDir, 'board.jsonl'),
      JSON.stringify({ seq: 31, agent: 'coordinator', text: '[done] SMP v1.1.5 launched' }) + '\n'
    );

    const g1LogsDir = path.join(baseDir, 'brain', g1CronId, '.system_generated', 'logs');
    fs.mkdirSync(g1LogsDir, { recursive: true });
    const g1Entries: unknown[] = [
      {
        step_index: 1300,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: cronCreatedIso,
        tool_calls: [
          {
            name: 'schedule',
            arguments: JSON.stringify({
              CronExpression: '0 * * * *',
              Prompt: 'Hourly /goal check for v1.1.6',
            }),
          },
        ],
      },
      {
        step_index: 1301,
        type: 'GENERIC',
        status: 'DONE',
        created_at: cronCreatedIso,
        content: `Tool is running as a background task with task id: ${g1CronId}/task-1301\nTask Description: Cron: 0 * * * *`,
      },
    ];
    for (let k = 0; k < 25; k++) {
      const tickIso = new Date(nowMs - (25 - k) * 60 * 1000).toISOString();
      g1Entries.push(
        {
          step_index: 1310 + k * 4,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: tickIso,
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${g1CronId}/task-1301 content=Hourly /goal check`,
        },
        {
          step_index: 1311 + k * 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tickIso,
          tool_calls: [{ name: 'run_command', arguments: '{"CommandLine":"tmux capture-pane"}' }],
        },
        {
          step_index: 1312 + k * 4,
          type: 'GENERIC',
          status: 'DONE',
          created_at: tickIso,
          content: 'OK',
        },
        {
          step_index: 1313 + k * 4,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: tickIso,
          content: `巡检 #${k + 1}：稳步运行。`,
        }
      );
    }
    fs.writeFileSync(
      path.join(g1LogsDir, 'transcript_full.jsonl'),
      g1Entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    );

    const enricher = new AgyEnricher(baseDir);
    try {
      const go2Res = enricher.enrich(go2Id, nowMs);
      expect(go2Res).not.toBeNull();
      expect(go2Res!.isRunning).toBe(false);
      expect(go2Res!.isMonitoring).toBe(true);
      expect(go2Res!.dispatchedWorkInCurrentTurn).toBe(false);
      expect(go2Res!.goalProgress?.active).toBe(true);
      expect(go2Res!.goalProgress?.mode).toBe('schedule');
      expect(go2Res!.goalProgress?.scheduleInfo?.kind).toBe('timer');
      expect(go2Res!.goalProgress?.scheduleInfo?.intervalText).toBe('每 3 小时');

      const g1Res = enricher.enrich(g1CronId, nowMs);
      expect(g1Res).not.toBeNull();
      expect(g1Res!.isRunning).toBe(false);
      expect(g1Res!.isMonitoring).toBe(true);
      expect(g1Res!.goalProgress?.active).toBe(true);
      expect(g1Res!.goalProgress?.mode).toBe('schedule');
      expect(g1Res!.goalProgress?.scheduleInfo?.kind).toBe('cron');
      expect(g1Res!.goalProgress?.scheduleInfo?.intervalText).toBe('Cron 0 * * * *');
    } finally {
      enricher.close();
    }
  });

  it('keeps an active Swarm in monitoring across Conversation compacted, wake_mode=working, and >2m worker handoff gaps', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-swarm-handoff-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const coordId = '88fd75fe-4f05-461b-b326-5987903041bf';
    const worker1Id = '012369e1-b583-40fe-9d73-909145e46764';
    const worker2Id = '95de0288-1c6b-4560-b814-663cbbf2c2fd';
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const workerRecentIso = new Date(nowMs - 45 * 1000).toISOString();

    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    // Coordinator finished replying to user (clean final reply), waiting on Swarm workers (not_fully_idle=1)
    insert.run(coordId, 'Agent Monitor', '已派发 3 路修复', 'CASCADE_RUN_STATUS_IDLE', 1, 4711, nowIso, nowIso);
    // Worker 1 momentarily IDLE between turns (45s ago), Worker 2 has zero timestamp in DB
    insert.run(worker1Id, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 65, workerRecentIso, '');
    insert.run(worker2Id, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 0, '0001-01-01 00:00:00+00:00', '');
    db.close();

    const swarmDir = path.join(baseDir, 'brain', coordId, '.system_generated', 'swarm');
    fs.mkdirSync(swarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'Fix Alt-Screen Scroll Overlays & Monitoring State Leaks',
        members: {
          coordinator: { conversation_id: coordId, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'wheel-sync-auditor': { conversation_id: worker1Id, role: 'worker', phase: 'RUNNING', wake_mode: 'anything', killed: false },
          'monitoring-state-fixer': { conversation_id: worker2Id, role: 'worker', phase: 'RUNNING', wake_mode: 'working', killed: false },
        },
      })
    );
    const boardPath = path.join(swarmDir, 'board.jsonl');
    fs.writeFileSync(
      boardPath,
      [
        JSON.stringify({ seq: 159, agent: 'coordinator', text: '[done] Previous round done' }),
        JSON.stringify({ seq: 163, agent: 'coordinator', kind: 'brief', text: '@monitoring-state-fixer Fix state leaks' }),
      ].join('\n') + '\n'
    );
    // Set board.jsonl mtime to 5 minutes ago (> old 2m limit, within new 10m handoff window)
    const fiveMinAgo = new Date(nowMs - 5 * 60 * 1000);
    fs.utimesSync(boardPath, fiveMinAgo, fiveMinAgo);

    const logsDir = path.join(baseDir, 'brain', coordId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    fs.writeFileSync(
      path.join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 4700, type: 'USER_INPUT', status: 'DONE', created_at: nowIso, content: '<USER_REQUEST>修复最近完成泄露</USER_REQUEST>' }),
        JSON.stringify({ step_index: 4701, type: 'CHECKPOINT', status: 'DONE', created_at: nowIso, content: '# Resuming from a compaction' }),
        JSON.stringify({ step_index: 4710, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: nowIso, content: '已新增 monitoring-state-fixer 并行修复。' }),
      ].join('\n') + '\n'
    );

    const enricher = new AgyEnricher(baseDir);
    try {
      const res = enricher.enrich(coordId, nowMs);
      expect(res).not.toBeNull();
      expect(res!.isRunning).toBe(false);
      expect(res!.isMonitoring).toBe(true);
      expect(res!.goalProgress?.active).toBe(true);
      expect(res!.goalProgress?.mode).toBe('swarm');
      expect(res!.goalProgress?.swarmInfo?.activeWorkers).toBeGreaterThanOrEqual(1);
    } finally {
      enricher.close();
    }
  });

  it('expires stale daemon crons, Wait-cancelled/TimerCondition timers, and abandoned IDLE /goal checklists while preserving active 24h daily crons at 18h elapsed', () => {
    // 1. Unit assertions on estimateCronMaxIntervalMs
    expect(estimateCronMaxIntervalMs('* * * * *')).toBe(60_000);
    expect(estimateCronMaxIntervalMs('*/5 * * * *')).toBe(5 * 60_000);
    expect(estimateCronMaxIntervalMs('0 * * * *')).toBe(60 * 60_000);
    expect(estimateCronMaxIntervalMs('0 */2 * * *')).toBe(2 * 60 * 60_000);
    expect(estimateCronMaxIntervalMs('0 23 * * *')).toBe(24 * 60 * 60_000);
    expect(estimateCronMaxIntervalMs('0 9 * * 1-5')).toBe(3 * 24 * 60 * 60_000);
    expect(estimateCronMaxIntervalMs('0 9 * * 0')).toBe(7 * 24 * 60 * 60_000);
    expect(estimateCronMaxIntervalMs('@daily')).toBe(24 * 60 * 60_000);
    expect(estimateCronMaxIntervalMs('@hourly')).toBe(60 * 60_000);

    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-stale-sched-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const nowMs = Date.parse('2026-12-25T10:00:00.000Z');
    const twentyDaysAgoIso = new Date(nowMs - 20 * 24 * 60 * 60 * 1000).toISOString();
    const eighteenHoursAgoIso = new Date(nowMs - 18 * 60 * 60 * 1000).toISOString();
    const fourDaysAgoIso = new Date(nowMs - 4 * 24 * 60 * 60 * 1000).toISOString();
    const tenMinAgoIso = new Date(nowMs - 10 * 60 * 1000).toISOString();

    const staleDaemonId = 'aaaa0001-1111-4222-8333-000000000001';
    const activeDailyId = 'aaaa0002-1111-4222-8333-000000000002';
    const expiredDailyId = 'aaaa0003-1111-4222-8333-000000000003';
    const abandonedGoalId = 'aaaa0004-1111-4222-8333-000000000004';
    const condCancelledId = 'aaaa0005-1111-4222-8333-000000000005';

    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run(staleDaemonId, 'Stale 1m Daemon', 'done', 'CASCADE_RUN_STATUS_IDLE', 0, 50, twentyDaysAgoIso, twentyDaysAgoIso);
    insert.run(activeDailyId, 'Daily 23:00 Diary', 'done', 'CASCADE_RUN_STATUS_IDLE', 0, 80, eighteenHoursAgoIso, eighteenHoursAgoIso);
    insert.run(expiredDailyId, 'Dead 23:00 Diary', 'done', 'CASCADE_RUN_STATUS_IDLE', 0, 80, fourDaysAgoIso, fourDaysAgoIso);
    insert.run(abandonedGoalId, 'Abandoned Goal', 'stopped', 'CASCADE_RUN_STATUS_IDLE', 0, 30, tenMinAgoIso, tenMinAgoIso);
    insert.run(condCancelledId, 'TimerCondition Done', 'done', 'CASCADE_RUN_STATUS_IDLE', 1, 20, tenMinAgoIso, tenMinAgoIso);
    db.close();

    const writeLog = (cid: string, entries: unknown[]) => {
      const logsDir = path.join(baseDir, 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript_full.jsonl'),
        entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
      );
    };

    // 1. Stale 1-minute daemon cron silent for 20 days -> MUST expire
    writeLog(staleDaemonId, [
      {
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: twentyDaysAgoIso,
        tool_calls: [{ name: 'schedule', args: { CronExpression: '* * * * *', IsDaemon: true, Prompt: 'check' } }],
      },
      {
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: twentyDaysAgoIso,
        content: '已配置定时巡检。',
      },
    ]);

    // 2. Active 24h daily daemon cron (`0 23 * * *`) with 18h elapsed since last trigger -> MUST stay monitoring!
    writeLog(activeDailyId, [
      {
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: fourDaysAgoIso,
        tool_calls: [{ name: 'schedule', args: { CronExpression: '0 23 * * *', IsDaemon: true, Prompt: '每日日记' } }],
      },
      {
        step_index: 11,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: fourDaysAgoIso,
        content: `Tool is running as a background task with task id: ${activeDailyId}/task-11\nTask Description: Cron: 0 23 * * *`,
      },
      {
        step_index: 70,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: eighteenHoursAgoIso,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${eighteenHoursAgoIso} sender=${activeDailyId}/task-11 content=每日日记`,
      },
      {
        step_index: 71,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: eighteenHoursAgoIso,
        content: '昨晚 23:00 每日总结已写入。',
      },
    ]);

    // 3. Dead 24h daily daemon cron silent for 4 days (> 36h15m grace, not_fully_idle=0) -> MUST expire
    writeLog(expiredDailyId, [
      {
        step_index: 10,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: fourDaysAgoIso,
        tool_calls: [{ name: 'schedule', args: { CronExpression: '0 23 * * *', IsDaemon: true, Prompt: '每日日记' } }],
      },
      {
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: fourDaysAgoIso,
        content: '已设置。',
      },
    ]);

    // 4. Abandoned /goal with 3/4 unfinished steps, IDLE + not_fully_idle=0, no schedule/swarm, 10m ago -> MUST be idle!
    writeLog(abandonedGoalId, [
      {
        step_index: 1,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: tenMinAgoIso,
        content: '<USER_REQUEST>\n/goal 完成 4 步发布检查\n</USER_REQUEST>',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: tenMinAgoIso,
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { status: 'done', title: 'Step 1' },
                { status: 'done', title: 'Step 2' },
                { status: 'done', title: 'Step 3' },
                { status: 'in_progress', title: 'Step 4' },
              ],
            },
          },
        ],
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: tenMinAgoIso,
        content: '前 3 步已完成，先暂停等待你的进一步指示。',
      },
    ]);

    // 5. Timer with explicit TimerCondition cancelled early by its watched task finishing
    writeLog(condCancelledId, [
      {
        step_index: 10,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: tenMinAgoIso,
        content: `Tool is running as a background task with task id: ${condCancelledId}/task-10\nTask Description: make pdf`,
      },
      {
        step_index: 11,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: tenMinAgoIso,
        tool_calls: [
          {
            name: 'schedule',
            args: {
              DurationSeconds: 3600,
              Prompt: 'build done?',
              TimerCondition: `${condCancelledId}/task-10`,
            },
          },
        ],
      },
      {
        step_index: 12,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: tenMinAgoIso,
        content: `Tool is running as a background task with task id: ${condCancelledId}/task-12\nTask Description: Timer: 1h`,
      },
      {
        step_index: 13,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: tenMinAgoIso,
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${tenMinAgoIso} sender=${condCancelledId}/task-10 content=Task id "${condCancelledId}/task-10" finished with result:\nOK`,
      },
      {
        step_index: 14,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: tenMinAgoIso,
        content: '编译完成。',
      },
    ]);

    const enricher = new AgyEnricher(baseDir);
    try {
      const staleDaemon = enricher.enrich(staleDaemonId, nowMs)!;
      expect(staleDaemon.isMonitoring).toBe(false);
      expect(staleDaemon.goalProgress).toBeNull();

      const activeDaily = enricher.enrich(activeDailyId, nowMs)!;
      expect(activeDaily.isMonitoring).toBe(true);
      expect(activeDaily.goalProgress?.active).toBe(true);
      expect(activeDaily.goalProgress?.scheduleInfo?.kind).toBe('cron');
      expect(activeDaily.goalProgress?.scheduleInfo?.intervalText).toBe('Cron 0 23 * * *');

      const expiredDaily = enricher.enrich(expiredDailyId, nowMs)!;
      expect(expiredDaily.isMonitoring).toBe(false);
      expect(expiredDaily.goalProgress).toBeNull();

      const abandonedGoal = enricher.enrich(abandonedGoalId, nowMs)!;
      expect(abandonedGoal.isMonitoring).toBe(false);
      expect(abandonedGoal.goalProgress?.active ?? false).toBe(false);

      const condCancelled = enricher.enrich(condCancelledId, nowMs)!;
      expect(condCancelled.isMonitoring).toBe(false);
      expect(condCancelled.goalProgress).toBeNull();
    } finally {
      enricher.close();
    }
  });

  it('drops swarmActive immediately and clears dispatchedWorkInCurrentTurn when coordinator concludes with [done] and swarm(kill) (exact %703 Upgrade Go2 USD & %61 JQ lifecycle)', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-agy-swarm-done-kill-'));
    dirs.push(baseDir);

    const dbPath = path.join(baseDir, 'conversation_summaries.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle INTEGER NOT NULL DEFAULT 0,
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL DEFAULT '',
        last_user_input_time TEXT NOT NULL DEFAULT ''
      );
    `);

    const nowMs = Date.parse('2026-12-25T09:48:45.000Z');
    const promptIso = '2026-12-25T09:42:58.375Z';
    const dispatchIso = '2026-12-25T09:46:57.000Z';
    const doneIso = '2026-12-25T09:48:27.000Z';
    const idleIso = '2026-12-25T09:48:42.900Z';

    const go2CoordId = 'd6ed6f26-8c89-458c-b4b4-94e81fdaec5a';
    const collisionAuthorId = '7422949a-104a-41ba-8517-e884d06aead9';
    const verifierId = 'ce381316-b622-4032-a5c3-abd433b7e270';
    const monitorId = '40a7086e-bcf2-4b4e-bcc7-a9636ec7dc0b';

    const unkilledCoordId = '7b2762ea-4c9a-402e-86dc-7f58dc55b004';
    const staleWorkerId = '7b2762ea-1111-2222-3333-444444444444';

    const killedNoDoneCoordId = '99990001-1111-4222-8333-000000000001';
    const killedOnlyWorkerId = '99990002-1111-4222-8333-000000000002';

    const insert = db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    // Case 1 (%703): coordinator dispatched @collision-author earlier in the SAME turn, then posted [done],
    // killed collision-author & verifier, and emitted final reply; monitor briefly runs causing not_fully_idle=1
    insert.run(go2CoordId, 'Check mixed and skill MoE USDs', '全部完成', 'CASCADE_RUN_STATUS_IDLE', 1, 236, idleIso, promptIso);
    insert.run(collisionAuthorId, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 171, doneIso, '');
    insert.run(verifierId, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 170, dispatchIso, '');
    insert.run(monitorId, '', '', 'CASCADE_RUN_STATUS_RUNNING', 1, 114, idleIso, '');

    // Case 2 (%61 / stale wake_mode): coordinator posted [done] without killing workers; worker still has stale wake_mode="working"
    insert.run(unkilledCoordId, 'V3 B.x Streamline', '3个小问题', 'CASCADE_RUN_STATUS_IDLE', 1, 239, idleIso, promptIso);
    insert.run(staleWorkerId, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 53, doneIso, '');

    // Case 3: coordinator killed all non-monitor workers WITHOUT posting [done] on board
    insert.run(killedNoDoneCoordId, 'All Killed Swarm', 'Done', 'CASCADE_RUN_STATUS_IDLE', 1, 40, idleIso, promptIso);
    insert.run(killedOnlyWorkerId, '', '', 'CASCADE_RUN_STATUS_IDLE', 0, 15, doneIso, '');
    db.close();

    // Setup Case 1 (%703)
    const go2SwarmDir = path.join(baseDir, 'brain', go2CoordId, '.system_generated', 'swarm');
    fs.mkdirSync(go2SwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(go2SwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Go2 collision URDF/USD upgrade and verification',
        members: {
          coordinator: { conversation_id: go2CoordId, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'collision-author': { conversation_id: collisionAuthorId, role: 'worker', phase: 'KILLED', wake_mode: 'working', killed: true },
          verifier: { conversation_id: verifierId, role: 'worker', phase: 'KILLED', wake_mode: 'working', killed: true },
          monitor: { conversation_id: monitorId, role: 'worker', phase: 'RUNNING', wake_mode: 'anything', killed: false },
        },
      })
    );
    const go2BoardPath = path.join(go2SwarmDir, 'board.jsonl');
    fs.writeFileSync(
      go2BoardPath,
      [
        JSON.stringify({ seq: 17, agent: 'coordinator', text: '@collision-author Please commit and push' }),
        JSON.stringify({ seq: 18, agent: 'collision-author', text: '@coordinator [done] Committed 2f0e6fa' }),
        JSON.stringify({ seq: 19, agent: 'coordinator', text: '[done] Switched all codebase defaults to go2_collision and committed/pushed 2f0e6fa' }),
      ].join('\n') + '\n'
    );
    const recentBoardDate = new Date(nowMs - 15_000);
    fs.utimesSync(go2BoardPath, recentBoardDate, recentBoardDate);

    const go2LogsDir = path.join(baseDir, 'brain', go2CoordId, '.system_generated', 'logs');
    fs.mkdirSync(go2LogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(go2LogsDir, 'transcript.jsonl'),
      [
        {
          step_index: 210,
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: promptIso,
          content: '<USER_REQUEST>\n完成后将对应的模型先进行一次commit和push\n</USER_REQUEST>',
        },
        {
          step_index: 223,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: dispatchIso,
          tool_calls: [
            { name: 'post_message', args: { text: '@collision-author Please execute scoped commit and push' } },
            { name: 'swarm_wait', args: { mentions_only: true, since: 16 } },
          ],
        },
        {
          step_index: 231,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: doneIso,
          tool_calls: [
            { name: 'post_message', args: { text: '[done] Switched all codebase defaults and pushed 2f0e6fa' } },
            { name: 'swarm', args: { action: 'kill', name: 'collision-author' } },
            { name: 'swarm', args: { action: 'kill', name: 'verifier' } },
          ],
        },
        {
          step_index: 235,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: doneIso,
          content: '全部代码切换、验证、commit 与 push 已完成：Commit 2f0e6fa。',
        },
      ].map((e) => JSON.stringify(e)).join('\n') + '\n'
    );

    // Setup Case 2 (concluded [done] with unkilled worker holding stale wake_mode="working")
    const unkilledSwarmDir = path.join(baseDir, 'brain', unkilledCoordId, '.system_generated', 'swarm');
    fs.mkdirSync(unkilledSwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(unkilledSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'V3 B.x Streamline & Diagram Plan',
        members: {
          coordinator: { conversation_id: unkilledCoordId, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', killed: false },
          'v3-analyst': { conversation_id: staleWorkerId, role: 'worker', phase: 'RUNNING', wake_mode: 'working', killed: false },
          monitor: { conversation_id: monitorId, role: 'worker', phase: 'RUNNING', wake_mode: 'anything', killed: false },
        },
      })
    );
    const unkilledBoardPath = path.join(unkilledSwarmDir, 'board.jsonl');
    fs.writeFileSync(
      unkilledBoardPath,
      [
        JSON.stringify({ seq: 46, agent: 'v3-analyst', text: '@coordinator [done] Audit complete' }),
        JSON.stringify({ seq: 48, agent: 'coordinator', text: '[done] Completed B.x audit; presenting 3 questions' }),
      ].join('\n') + '\n'
    );
    fs.utimesSync(unkilledBoardPath, recentBoardDate, recentBoardDate);
    const unkilledLogsDir = path.join(baseDir, 'brain', unkilledCoordId, '.system_generated', 'logs');
    fs.mkdirSync(unkilledLogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(unkilledLogsDir, 'transcript.jsonl'),
      [
        { step_index: 215, type: 'USER_INPUT', status: 'DONE', created_at: promptIso, content: '<USER_REQUEST>精简 V3</USER_REQUEST>' },
        { step_index: 219, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: dispatchIso, tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'v3-analyst', brief: 'audit' } }] },
        { step_index: 236, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: doneIso, tool_calls: [{ name: 'post_message', args: { text: '[done] Completed B.x audit' } }] },
        { step_index: 238, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: doneIso, content: '动笔前需你拍板 3 个小问题。' },
      ].map((e) => JSON.stringify(e)).join('\n') + '\n'
    );

    // Setup Case 3 (all non-monitor workers killed without a [done] post on board)
    const killedSwarmDir = path.join(baseDir, 'brain', killedNoDoneCoordId, '.system_generated', 'swarm');
    fs.mkdirSync(killedSwarmDir, { recursive: true });
    fs.writeFileSync(
      path.join(killedSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Quick Swarm',
        members: {
          coordinator: { conversation_id: killedNoDoneCoordId, role: 'coordinator', phase: 'RUNNING', killed: false },
          worker1: { conversation_id: killedOnlyWorkerId, role: 'worker', phase: 'KILLED', wake_mode: 'working', killed: true },
          monitor: { conversation_id: monitorId, role: 'worker', phase: 'RUNNING', wake_mode: 'anything', killed: false },
        },
      })
    );
    fs.writeFileSync(
      path.join(killedSwarmDir, 'board.jsonl'),
      JSON.stringify({ seq: 2, agent: 'worker1', text: '@coordinator [done] Fixed' }) + '\n'
    );
    const killedLogsDir = path.join(baseDir, 'brain', killedNoDoneCoordId, '.system_generated', 'logs');
    fs.mkdirSync(killedLogsDir, { recursive: true });
    fs.writeFileSync(
      path.join(killedLogsDir, 'transcript.jsonl'),
      [
        { step_index: 38, type: 'USER_INPUT', status: 'DONE', created_at: promptIso, content: '<USER_REQUEST>清理 worker</USER_REQUEST>' },
        { step_index: 39, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: doneIso, tool_calls: [{ name: 'swarm', args: { action: 'kill', name: 'worker1' } }, { name: 'swarm', args: { action: 'title', title: 'Done' } }] },
        { step_index: 40, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: doneIso, content: '已清理完毕。' },
      ].map((e) => JSON.stringify(e)).join('\n') + '\n'
    );

    const enricher = new AgyEnricher(baseDir);
    try {
      const go2Res = enricher.enrich(go2CoordId, nowMs)!;
      expect(go2Res.isRunning).toBe(false);
      expect(go2Res.isMonitoring).toBe(false);
      expect(go2Res.swarmConcluded).toBe(true);
      expect(go2Res.dispatchedWorkInCurrentTurn).toBe(false);
      expect(go2Res.goalProgress).toBeNull();
      expect(go2Res.hasReplyForLatestPrompt).toBe(true);

      const unkilledRes = enricher.enrich(unkilledCoordId, nowMs)!;
      expect(unkilledRes.isRunning).toBe(false);
      expect(unkilledRes.isMonitoring).toBe(false);
      expect(unkilledRes.swarmConcluded).toBe(true);
      expect(unkilledRes.dispatchedWorkInCurrentTurn).toBe(false);
      expect(unkilledRes.goalProgress).toBeNull();

      const killedOnlyRes = enricher.enrich(killedNoDoneCoordId, nowMs)!;
      expect(killedOnlyRes.isRunning).toBe(false);
      expect(killedOnlyRes.isMonitoring).toBe(false);
      expect(killedOnlyRes.swarmConcluded).toBe(true);
      expect(killedOnlyRes.dispatchedWorkInCurrentTurn).toBe(false);
      expect(killedOnlyRes.goalProgress).toBeNull();
    } finally {
      enricher.close();
    }
  });
});

describe('Agent Detector remote patterns', () => {
  const baseRaw: RawTmuxPane = {
    sessionId: '$1',
    sessionName: 'g1',
    sessionAttached: true,
    windowId: '@1',
    windowIndex: 1,
    windowName: 'main',
    windowActive: true,
    windowZoomed: false,
    windowPaneCount: 1,
    paneId: '%1',
    paneIndex: 1,
    active: true,
    pid: 12345,
    currentCommand: 'zsh',
    currentPath: '/home/user',
    paneTitle: 'user@host:~',
    width: 120,
    height: 40,
    dead: false,
  };

  it('extracts conversation UUID from --conversation and --resume flags', () => {
    expect(extractConversationId('agy --conversation=3cf823b0-b4b5-4991-ade8-8abd31ecdf12')).toBe(
      '3cf823b0-b4b5-4991-ade8-8abd31ecdf12'
    );
    expect(extractConversationId('agy --resume 82693798-b86d-485f-9f7d-4c887d6dc829')).toBe(
      '82693798-b86d-485f-9f7d-4c887d6dc829'
    );
    expect(extractConversationId('agy2 --resume=8E51BF5C-5201-4EE3-892F-919CEDE41F0A')).toBe(
      '8e51bf5c-5201-4ee3-892f-919cede41f0a'
    );
  });

  it('detects remote agy --resume, agy2, codex, opencode, and Gemini CLI panes', () => {
    const agyResume = detectAgent(
      { ...baseRaw, currentCommand: 'agy', paneTitle: 'agy --resume 82693798-b86d-485f-9f7d-4c887d6dc829' },
      false
    );
    expect(agyResume).toEqual({
      isAgent: true,
      agentKind: 'agy',
      conversationId: '82693798-b86d-485f-9f7d-4c887d6dc829',
    });

    const agy2 = detectAgent(
      { ...baseRaw, currentCommand: 'agy', paneTitle: 'agy2 --conversation=8e51bf5c-5201-4ee3-892f-919cede41f0a' },
      false
    );
    expect(agy2).toEqual({
      isAgent: true,
      agentKind: 'agy2',
      conversationId: '8e51bf5c-5201-4ee3-892f-919cede41f0a',
    });

    const gemini = detectAgent(
      { ...baseRaw, currentCommand: 'node', paneTitle: '✦ 🐋 trainer CUDA占用与容器下载' },
      false
    );
    expect(gemini).toEqual({
      isAgent: true,
      agentKind: 'generic_agent',
      conversationId: null,
    });

    const opencodeMentioningCodex = detectAgent(
      { ...baseRaw, currentCommand: 'opencode', paneTitle: 'OC | 阅读 Codex 对话 01a1c9d4' },
      false
    );
    expect(opencodeMentioningCodex).toEqual({
      isAgent: true,
      agentKind: 'opencode',
      conversationId: null,
    });

    const plainNode = detectAgent(
      { ...baseRaw, currentCommand: 'node', paneTitle: 'vite dev server' },
      false
    );
    expect(plainNode).toEqual({
      isAgent: false,
      agentKind: 'shell',
      conversationId: null,
    });
  });
});
