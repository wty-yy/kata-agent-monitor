import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AgyEnricher } from '../enrichment/agy-enricher.js';
import {
  FeishuAgentMonitor,
  computeFeishuSessionSortTimestamp,
  makeFeishuPaneId,
  parseAgyTranscriptTurns,
  parseFeishuConfigYaml,
} from '../enrichment/feishu-agent.js';
import {
  extractRawUserPromptText,
  extractRealUserPrompt,
} from '../enrichment/terminal-cleaner.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup error
    }
  }
});

describe('Feishu Agent headless conversation support', () => {
  it('strips feishu-agent system prompt wrappers and extracts the exact user request', () => {
    const wrapped = [
      '<USER_REQUEST>',
      'You are operating as a headless Antigravity (`agy`) first-line assistant bridged to Feishu.',
      '- CRITICAL APPROVAL RULE: ...',
      '## User Request',
      '<<<BEGIN_USER_REQUEST>>>',
      '帮我看下 gpu-node-1 上训练日志',
      '顺便对比下最近两次权重',
      '<<<END_USER_REQUEST>>>',
      '</USER_REQUEST>',
    ].join('\n');

    expect(extractRawUserPromptText(wrapped)).toBe(
      '帮我看下 gpu-node-1 上训练日志\n顺便对比下最近两次权重',
    );
    expect(extractRealUserPrompt(wrapped)).toBe(
      '帮我看下 gpu-node-1 上训练日志 顺便对比下最近两次权重',
    );
  });

  it('parses feishu-agent config.yaml workspaces, db_path, and agy accounts', () => {
    const baseDir = '/tmp/mock-feishu';
    const yaml = `
app:
  db_path: "./data/feishu_agent.db"
workspaces:
  default: "notes"
  items:
    notes:
      path: "~/workspace/notes"
      description: "Local notes"
    robotics:
      path: "/home/dev/projects/robotics"
      description: "Robot repo"
agy:
  binary: "agy"
  accounts:
    agy2: "agy2"
`;
    const cfg = parseFeishuConfigYaml(yaml, baseDir);
    expect(cfg.dbPath).toBe('/tmp/mock-feishu/data/feishu_agent.db');
    expect(cfg.defaultWorkspace).toBe('notes');
    expect(cfg.workspaces).toHaveLength(2);
    expect(cfg.workspaces[1]).toEqual({
      name: 'robotics',
      path: '/home/dev/projects/robotics',
      description: 'Robot repo',
    });
    expect(cfg.accountBinaries.agy2).toBe('agy2');
  });

  it('parses agy transcript.jsonl into structured Antigravity turns with thinking, tools, and replies', () => {
    const jsonl = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-21T07:00:00Z',
        content: '<USER_REQUEST>\nSystem...\n<<<BEGIN_USER_REQUEST>>>\n检查服务状态\n<<<END_USER_REQUEST>>>\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-21T07:00:02Z',
        model: 'gemini-4-neon-xhigh',
        thinking: 'Checking systemd service health first.',
        tool_calls: [
          {
            name: 'run_command',
            arguments: JSON.stringify({
              CommandLine: 'systemctl --user status agent-monitor.service',
              toolSummary: 'Check service status',
            }),
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'DONE',
        exit_code: 0,
        created_at: '2026-12-21T07:00:03Z',
        content: 'Created At: 2026-12-21T15:00:03+08:00\nCompleted At: 2026-12-21T15:00:03+08:00\nactive (running)',
      }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-21T07:00:05Z',
        model: 'gemini-4-neon-xhigh',
        content: '服务运行正常：**active (running)**。',
      }),
    ].join('\n');

    const parsed = parseAgyTranscriptTurns(jsonl, { isCurrentlyRunning: false });
    expect(parsed.totalTurns).toBe(1);
    expect(parsed.turns[0].userPrompt).toBe('检查服务状态');
    expect(parsed.turns[0].model).toBe('gemini-4-neon-xhigh');
    expect(parsed.turns[0].thinkingBlocks).toEqual(['Checking systemd service health first.']);
    expect(parsed.turns[0].toolSteps).toHaveLength(1);
    expect(parsed.turns[0].toolSteps[0].summary).toContain('Check service status');
    expect(parsed.turns[0].toolSteps[0].outputPreview).toBe('active (running)');
    expect(parsed.turns[0].toolSteps[0].status).toBe('done');
    expect(parsed.turns[0].assistantReply).toBe('服务运行正常：**active (running)**。');
  });

  it('lists active turns, approvals, goals, reads transcript, and updates session settings cleanly in SQLite', () => {
    const feishuDir = makeTempDir('am-feishu-dir-');
    const agyBaseDir = makeTempDir('am-agy-base-');
    const dataDir = path.join(feishuDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const dbPath = path.join(dataDir, 'feishu_agent.db');
    fs.writeFileSync(
      path.join(feishuDir, 'config.yaml'),
      `
app:
  db_path: "./data/feishu_agent.db"
workspaces:
  default: "notes"
  items:
    notes:
      path: "${feishuDir}"
      description: "Notes"
    code:
      path: "${agyBaseDir}"
      description: "Code"
agy:
  binary: "agy"
  accounts:
    agy2: "agy2"
`,
    );

    const convId = '11111111-2222-3333-4444-555555555555';
    const chatId = 'oc_chat123::thread::om_thread456';
    const paneId = makeFeishuPaneId(chatId);
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const nowIso = new Date().toISOString();

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE chat_sessions (
        chat_id TEXT PRIMARY KEY,
        workspace_name TEXT NOT NULL,
        doc_alias TEXT NOT NULL,
        agy_conversation_id TEXT,
        model_override TEXT,
        updated_at TEXT NOT NULL,
        auto_approve_mode TEXT,
        account_override TEXT
      );
      CREATE TABLE active_turns (
        turn_token TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        requester_open_id TEXT NOT NULL,
        workspace_name TEXT NOT NULL,
        doc_alias TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE pending_approvals (
        approval_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        doc_label TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE goal_tasks (
        goal_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        feishu_chat_id TEXT NOT NULL,
        task_kind TEXT NOT NULL DEFAULT 'goal',
        status TEXT NOT NULL,
        goal_prompt TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL DEFAULT 900,
        max_iterations INTEGER NOT NULL DEFAULT 0,
        iteration_count INTEGER NOT NULL DEFAULT 0,
        next_run_at TEXT NOT NULL,
        last_run_at TEXT,
        last_summary TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
    `);

    db.prepare(
      `INSERT INTO chat_sessions VALUES (?, 'notes', '', ?, NULL, ?, NULL, NULL)`,
    ).run(chatId, convId, nowIso);
    db.prepare(
      `INSERT INTO active_turns VALUES ('turn_1', ?, 'ou_1', 'notes', '', ?, ?)`,
    ).run(chatId, nowIso, futureIso);
    db.prepare(
      `INSERT INTO pending_approvals VALUES ('apr_1', ?, 'replace_block', '周报', '替换第 3 段内容', 'pending', ?, ?)`,
    ).run(chatId, nowIso, futureIso);
    db.prepare(
      `INSERT INTO goal_tasks VALUES ('goal_1', ?, 'oc_chat123', 'goal', 'active', '盯紧训练直到完成', 300, 10, 3, ?, ?, '第 3 轮检查通过', ?)`,
    ).run(chatId, futureIso, nowIso, nowIso);
    db.close();

    // Seed brain transcript
    const logDir = path.join(agyBaseDir, 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: nowIso,
        content: '<<<BEGIN_USER_REQUEST>>>\n你好飞书\n<<<END_USER_REQUEST>>>',
      })}\n${JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: nowIso,
        model: 'gemini-4-neon-xhigh',
        content: '收到，一切正常！',
      })}\n`,
    );

    const monitor = new FeishuAgentMonitor({ feishuDir, agyBaseDir });
    const enricher = new AgyEnricher(agyBaseDir);
    try {
      expect(monitor.isAvailable()).toBe(true);
      const list = monitor.listSessions();
      expect(list).toHaveLength(1);
      expect(list[0].paneId).toBe(paneId);
      expect(list[0].isRunning).toBe(true);
      expect(list[0].isWaitingApproval).toBe(true);
      expect(list[0].feishuGoalProgress?.doneSteps).toBe(3);
      expect(list[0].feishuGoalProgress?.totalSteps).toBe(10);

      const transcript = monitor.readTranscript(`local::${paneId}`, paneId, enricher);
      expect(transcript.turns).toHaveLength(1);
      expect(transcript.turns[0].userPrompt).toBe('你好飞书');
      expect(transcript.turns[0].assistantReply).toBe('收到，一切正常！');

      // Update session metadata
      const updated = monitor.updateSession(paneId, {
        workspaceName: 'code',
        accountOverride: 'agy2',
        modelOverride: 'gemini-4-neon-high',
        autoApproveMode: 'all',
        docAlias: 'diary',
      });
      expect(updated.workspaceName).toBe('code');
      expect(updated.agentKind).toBe('agy2');
      expect(updated.meta.modelOverride).toBe('gemini-4-neon-high');
      expect(updated.meta.autoApproveMode).toBe('all');
      expect(updated.meta.docAlias).toBe('diary');

      // Reset conversation context
      const reset = monitor.updateSession(paneId, { resetConversation: true });
      expect(reset.conversationId).toBeNull();
    } finally {
      monitor.close();
      enricher.close();
    }
  });

  it('orders Feishu topics strictly by most recent reply completion time descending rather than stale chat_sessions.updated_at or idle alarms', () => {
    const feishuDir = makeTempDir('am-feishu-sort-dir-');
    const agyBaseDir = makeTempDir('am-agy-sort-base-');
    const dataDir = path.join(feishuDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const dbPath = path.join(dataDir, 'feishu_agent.db');
    fs.writeFileSync(
      path.join(feishuDir, 'config.yaml'),
      `
app:
  db_path: "./data/feishu_agent.db"
workspaces:
  default: "notes"
  items:
    notes:
      path: "${feishuDir}"
`,
    );

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE chat_sessions (
        chat_id TEXT PRIMARY KEY,
        workspace_name TEXT NOT NULL,
        doc_alias TEXT NOT NULL,
        agy_conversation_id TEXT,
        model_override TEXT,
        updated_at TEXT NOT NULL,
        auto_approve_mode TEXT,
        account_override TEXT
      );
      CREATE TABLE active_turns (
        turn_token TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE pending_approvals (
        approval_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        action_type TEXT NOT NULL,
        doc_label TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE goal_tasks (
        goal_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        feishu_chat_id TEXT NOT NULL,
        task_kind TEXT NOT NULL DEFAULT 'goal',
        status TEXT NOT NULL,
        goal_prompt TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL DEFAULT 900,
        max_iterations INTEGER NOT NULL DEFAULT 0,
        iteration_count INTEGER NOT NULL DEFAULT 0,
        next_run_at TEXT NOT NULL,
        last_run_at TEXT,
        last_summary TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
    `);

    const convLatest = 'aaaaaaaa-0000-0000-0000-000000000001';
    const convMidAlarm = 'bbbbbbbb-0000-0000-0000-000000000002';
    const convOldest = 'cccccccc-0000-0000-0000-000000000003';

    // convLatest was created earliest in DB (Dec 17) but completed most recently (Dec 21 07:20Z)
    // convMidAlarm has an idle active alarm and completed Dec 20 17:02Z
    // convOldest has the newest DB updated_at (Dec 20 06:23Z) but completed earlier (Dec 20 06:32Z)
    db.prepare(`INSERT INTO chat_sessions VALUES (?, 'notes', '', ?, NULL, ?, NULL, NULL)`).run(
      'oc_chat::thread::latest',
      convLatest,
      '2026-12-17T17:59:09+00:00',
    );
    db.prepare(`INSERT INTO chat_sessions VALUES (?, 'notes', '', ?, NULL, ?, NULL, NULL)`).run(
      'oc_chat::thread::mid_alarm',
      convMidAlarm,
      '2026-12-17T15:30:36+00:00',
    );
    db.prepare(`INSERT INTO chat_sessions VALUES (?, 'notes', '', ?, NULL, ?, NULL, NULL)`).run(
      'oc_chat::thread::oldest',
      convOldest,
      '2026-12-20T06:23:29+00:00',
    );
    db.prepare(
      `INSERT INTO goal_tasks VALUES ('alarm_1', ?, 'oc_chat', 'alarm', 'active', '每日巡检', 86400, 0, 1, '2026-12-22T00:00:00Z', '2026-12-20T17:02:00Z', 'ok', '2026-12-20T17:02:00Z')`,
    ).run('oc_chat::thread::mid_alarm');
    db.close();

    const seedTranscript = (cid: string, replyIso: string) => {
      const logDir = path.join(agyBaseDir, 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        `${JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          created_at: replyIso,
          content: `<<<BEGIN_USER_REQUEST>>>\nhello ${cid}\n<<<END_USER_REQUEST>>>`,
        })}\n${JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: replyIso,
          content: `done ${cid}`,
        })}\n`,
      );
    };

    seedTranscript(convLatest, '2026-12-21T07:20:00Z');
    seedTranscript(convMidAlarm, '2026-12-20T17:02:00Z');
    seedTranscript(convOldest, '2026-12-20T06:32:00Z');

    const monitor = new FeishuAgentMonitor({ feishuDir, agyBaseDir });
    const enricher = new AgyEnricher(agyBaseDir);
    try {
      const list = monitor.listSessions({ agyEnricher: enricher });
      expect(list.map((s) => s.conversationId)).toEqual([convLatest, convMidAlarm, convOldest]);
    } finally {
      monitor.close();
      enricher.close();
    }

    // Pure sort-timestamp checks: reply completion wins over newer config-edit dbUpdatedAt,
    // while actively running/approval turns float to the top.
    expect(
      computeFeishuSessionSortTimestamp({
        latestReplyAt: 1_000,
        dbUpdatedAt: 9_999,
        isRunning: false,
      }),
    ).toBe(1_000);
    expect(
      computeFeishuSessionSortTimestamp({
        latestReplyAt: 1_000,
        dbUpdatedAt: 500,
        isRunning: true,
        now: 50_000,
      }),
    ).toBe(50_000);
  });
});
