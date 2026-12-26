import type { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService, SESSION_COOKIE_NAME } from '../auth.js';
import { AppDatabase } from '../db.js';
import type { HostDriver, RawTmuxPane } from '../drivers/types.js';
import { AgyEnricher } from '../enrichment/agy-enricher.js';
import {
  FeishuAgentMonitor,
  FeishuLocalBridgeError,
  type FeishuCardActionHelperPayload,
  type FeishuCardActionHelperResult,
  computeFeishuLocalBridgeToken,
  computeFeishuSessionSortTimestamp,
  extractFeishuMessageTitle,
  formatMergedQueuedMessages,
  makeFeishuPaneId,
  normalizeFeishuAutoApproveMode,
  normalizeFeishuTopicTitle,
  normalizeLocalBridgeBaseUrl,
  parseAgyTranscriptTurns,
  parseFeishuConfigYaml,
  resolveFeishuDisplayTitle,
  stripFeishuSenderPrefix,
} from '../enrichment/feishu-agent.js';
import { MonitorEngine } from '../engine/monitor.js';
import { evaluatePaneTransition } from '../engine/state-machine.js';
import {
  extractRawUserPromptText,
  extractRealUserPrompt,
} from '../enrichment/terminal-cleaner.js';
import { createServer } from '../server.js';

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

  it('extracts clean Feishu topic titles from message bodies and strips sender/mention/pin prefixes', () => {
    expect(stripFeishuSenderPrefix('Gemini助手: 调试')).toBe('调试');
    expect(stripFeishuSenderPrefix('Gemini助手：skillmoe-go2')).toBe('skillmoe-go2');
    expect(stripFeishuSenderPrefix('Feishu Agent: hbot')).toBe('hbot');
    expect(stripFeishuSenderPrefix('wty-yy: 日记', ['wty-yy'])).toBe('日记');
    expect(stripFeishuSenderPrefix('wty-yy：报销管理', ['wty-yy'])).toBe('报销管理');

    // Legitimate colons are preserved
    expect(normalizeFeishuTopicTitle('14:30 组会同步')).toBe('14:30 组会同步');
    expect(normalizeFeishuTopicTitle('https://open.feishu.cn/docs')).toBe(
      'https://open.feishu.cn/docs',
    );
    expect(normalizeFeishuTopicTitle('go2: train')).toBe('go2: train');

    // Mentions, pin decorations, card subtitles, and media tags are stripped cleanly
    expect(normalizeFeishuTopicTitle('📌 skillmoe-g1\n由 Gemini助手托管 · 支持 /rename 原地改名')).toBe(
      'skillmoe-g1',
    );
    expect(normalizeFeishuTopicTitle('<at user_id="ou_1">Gemini助手</at> 报销管理')).toBe(
      '报销管理',
    );
    expect(normalizeFeishuTopicTitle('@_user_1 你能看到这个群么')).toBe('你能看到这个群么');
    expect(normalizeFeishuTopicTitle('[图片] [图片] 报销单整理')).toBe('报销单整理');
    expect(normalizeFeishuTopicTitle('[FEISHU SCHEDULED ALARM · alarm_1] 巡检')).toBeNull();
    expect(normalizeFeishuTopicTitle('(No text provided; refer to the attached files above.)')).toBeNull();
    expect(normalizeFeishuTopicTitle('This message was recalled')).toBeNull();

    // Feishu IM Open API message payloads
    expect(
      extractFeishuMessageTitle(
        'post',
        JSON.stringify({
          title: '',
          content: [[{ tag: 'text', text: '报销管理', style: [] }]],
        }),
      ),
    ).toBe('报销管理');

    expect(
      extractFeishuMessageTitle(
        'post',
        JSON.stringify({
          title: '周报汇总',
          content: [[{ tag: 'text', text: '正文内容' }]],
        }),
      ),
    ).toBe('周报汇总');

    expect(
      extractFeishuMessageTitle(
        'post',
        JSON.stringify({
          title: '',
          content: [
            [{ tag: 'img', image_key: 'img_1' }],
            [{ tag: 'at', user_id: 'ou_bot' }, { tag: 'text', text: '帮我看看这个显示' }],
          ],
        }),
      ),
    ).toBe('帮我看看这个显示');

    expect(
      extractFeishuMessageTitle(
        'post',
        JSON.stringify({
          zh_cn: {
            title: '',
            content: [[{ tag: 'text', text: '日记' }]],
          },
        }),
      ),
    ).toBe('日记');

    expect(
      extractFeishuMessageTitle('text', JSON.stringify({ text: '@_user_1 你能看到这个群么' })),
    ).toBe('你能看到这个群么');

    expect(
      extractFeishuMessageTitle(
        'interactive',
        JSON.stringify({
          title: '📌 skillmoe-g1\n由 Gemini助手托管 · 支持 /rename 原地改名',
          elements: [[{ tag: 'text', text: '请升级至最新版本客户端，以查看内容' }]],
        }),
      ),
    ).toBe('skillmoe-g1');

    expect(
      extractFeishuMessageTitle(
        'interactive',
        JSON.stringify({
          header: { title: { tag: 'plain_text', content: '📌 机器人冰超' } },
        }),
      ),
    ).toBe('机器人冰超');

    expect(extractFeishuMessageTitle('text', 'This message was recalled')).toBeNull();
  });

  it('enforces Feishu title precedence (topicTitle > firstPrompt > rawTitle > latestPrompt > goalTitle) while preserving manual customAlias override', () => {
    // 1. Explicit Feishu topic title always beats agy title, latest prompt, and active goal title
    expect(
      resolveFeishuDisplayTitle({
        topicTitle: 'Gemini助手: skillmoe-g1',
        firstPrompt: '你帮我看一下之前关于 skill MoE 的对话',
        rawTitle: '三线协同与总监督',
        latestPrompt: '或者你帮我一键关闭吧',
        goalTitle: '三线协同与总监督（4090_133）',
        workspaceName: 'notes',
        hasThread: true,
      }),
    ).toBe('skillmoe-g1');

    // 2. When topicTitle is missing, firstPrompt beats agy title / latestPrompt / goalTitle
    expect(
      resolveFeishuDisplayTitle({
        topicTitle: null,
        firstPrompt: '日记',
        rawTitle: null,
        latestPrompt: '[FEISHU SCHEDULED ALARM · alarm_1] 晚间日记提醒',
        goalTitle: '每日晚间复盘',
        workspaceName: 'notes',
        hasThread: true,
      }),
    ).toBe('日记');

    // 3. When neither topicTitle nor firstPrompt exists, falls back through rawTitle -> latestPrompt -> goalTitle -> default
    expect(
      resolveFeishuDisplayTitle({
        topicTitle: null,
        firstPrompt: null,
        rawTitle: '总结报告',
        latestPrompt: '继续',
        goalTitle: '目标',
        workspaceName: 'notes',
        hasThread: true,
      }),
    ).toBe('总结报告');

    expect(
      resolveFeishuDisplayTitle({
        topicTitle: null,
        firstPrompt: null,
        rawTitle: null,
        latestPrompt: '[FEISHU SCHEDULED ALARM · 1]',
        goalTitle: null,
        workspaceName: 'notes',
        hasThread: true,
      }),
    ).toBe('飞书话题 · notes');

    // 4. Manual customAlias stored in Agent Monitor DB remains preserved alongside conversationTitle
    const evaluated = evaluatePaneTransition({
      hostId: 'local',
      hostName: '本机',
      raw: {
        sessionId: '$feishu-agent',
        sessionName: 'feishu-agent',
        sessionAttached: true,
        windowId: '@feishu-agent',
        windowIndex: 1,
        windowName: '飞书对话',
        windowActive: false,
        paneId: 'feishu:534726542d5a',
        paneIndex: 1,
        width: 120,
        height: 40,
        windowPaneCount: 1,
        windowZoomed: false,
        active: false,
        dead: false,
        currentCommand: 'agy',
        paneTitle: '飞书话题 · notes',
        currentPath: '/tmp',
        pid: 0,
      },
      isAgent: true,
      agentKind: 'agy',
      conversationId: '2e5e6fce-b22b-4339-8d43-ded2cabed254',
      plainCapture: null,
      native: {
        conversationTitle: 'skillmoe-g1',
        status: 'CASCADE_RUN_STATUS_IDLE',
        stepCount: 1,
        isRunning: false,
        isMonitoring: false,
        waitingForUser: false,
        promptHint: null,
        latestReply: null,
        latestPrompt: null,
        hasReplyForLatestPrompt: false,
        currentProgress: null,
        goalProgress: null,
        lastModifiedMs: Date.now(),
        lastPromptAtMs: null,
        source: 'native',
      },
      prev: null,
      persisted: {
        paneKey: 'local::feishu:534726542d5a',
        unread: false,
        pinned: false,
        customAlias: '我的自定义飞书别名',
        lastCompletedAt: null,
        lastReadAt: null,
        lastPromptAt: null,
        latestReply: null,
        archivedAt: null,
        unarchivedAt: null,
        updatedAt: Date.now(),
      },
      isInitialPoll: true,
      silenceThresholdMs: 4000,
      now: Date.now(),
    });
    expect(evaluated.pane.conversationTitle).toBe('skillmoe-g1');
    expect(evaluated.pane.customAlias).toBe('我的自定义飞书别名');
  });

  it('reads DB topic_title directly, fetches & disk-caches missing root titles via Feishu API, and degrades cleanly offline', async () => {
    const feishuDir = makeTempDir('am-feishu-title-dir-');
    const agyBaseDir = makeTempDir('am-feishu-title-agy-');
    const dataDir = path.join(feishuDir, 'data');
    const cachePath = path.join(feishuDir, 'topic-title-cache.json');
    fs.mkdirSync(dataDir, { recursive: true });

    const dbPath = path.join(dataDir, 'feishu_agent.db');
    fs.writeFileSync(
      path.join(feishuDir, 'config.yaml'),
      `
app:
  db_path: "./data/feishu_agent.db"
feishu:
  domain: "feishu"
workspaces:
  default: "notes"
  items:
    notes:
      path: "${feishuDir}"
`,
    );
    fs.writeFileSync(
      path.join(feishuDir, '.env'),
      'FEISHU_APP_ID=cli_test_app_123\nFEISHU_APP_SECRET=sec_test_secret_456\n',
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
        account_override TEXT,
        topic_title TEXT,
        topic_root_message_id TEXT,
        topic_created_at TEXT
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

    const convDbTitle = '10000000-0000-0000-0000-000000000001';
    const convApiExpense = '10000000-0000-0000-0000-000000000002';
    const convOfflineFirst = '10000000-0000-0000-0000-000000000003';
    const iso = '2026-12-25T06:00:00Z';

    // 1) Has explicit chat_sessions.topic_title -> must NEVER call Feishu API
    db.prepare(
      `INSERT INTO chat_sessions VALUES (?, 'notes', '', ?, NULL, ?, NULL, NULL, 'skillmoe-g1', 'om_db_topic_1', ?)`,
    ).run('oc_group::thread::om_db_topic_1', convDbTitle, iso, iso);

    // 2) NULL topic_title, user-created root message -> API resolves "报销管理"
    db.prepare(
      `INSERT INTO chat_sessions VALUES (?, 'notes', '', ?, NULL, ?, NULL, NULL, NULL, NULL, NULL)`,
    ).run('oc_group::thread::om_api_expense', convApiExpense, iso);

    // 3) NULL topic_title, API returns recalled -> falls back to transcript firstPrompt "日记"
    db.prepare(
      `INSERT INTO chat_sessions VALUES (?, 'notes', '', ?, NULL, ?, NULL, NULL, NULL, NULL, NULL)`,
    ).run('oc_group::thread::om_api_recalled', convOfflineFirst, iso);
    db.close();

    const seedTranscript = (cid: string, firstUserPrompt: string, latestUserPrompt: string) => {
      const logDir = path.join(agyBaseDir, 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            created_at: iso,
            content: `<<<BEGIN_USER_REQUEST>>>\n${firstUserPrompt}\n<<<END_USER_REQUEST>>>`,
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: iso,
            content: 'ok 1',
          }),
          JSON.stringify({
            step_index: 2,
            type: 'USER_INPUT',
            created_at: iso,
            content: `<<<BEGIN_USER_REQUEST>>>\n${latestUserPrompt}\n<<<END_USER_REQUEST>>>`,
          }),
          JSON.stringify({
            step_index: 3,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: iso,
            content: 'ok 2',
          }),
        ].join('\n') + '\n',
      );
    };

    seedTranscript(convDbTitle, '首条对话', '或者你帮我一键关闭吧');
    seedTranscript(convApiExpense, '你看看能否访问到我的wps云盘的文件夹', '今天报销到账了，一共 11600');
    seedTranscript(convOfflineFirst, '日记', '[FEISHU SCHEDULED ALARM · 1]');

    const fetchedUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: 't-mock-token', expire: 7200 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/im/v1/messages/om_api_expense')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [
                {
                  msg_type: 'post',
                  sender: { sender_type: 'user' },
                  body: {
                    content: JSON.stringify({
                      title: '',
                      content: [[{ tag: 'text', text: '报销管理', style: [] }]],
                    }),
                  },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.endsWith('/im/v1/messages/om_api_recalled')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: [{ msg_type: 'text', body: { content: 'This message was recalled' } }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 404 }), { status: 404 });
    };

    let activityCalls = 0;
    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      topicTitleCachePath: cachePath,
      enableFeishuApiLookup: true,
      fetchImpl: mockFetch,
      onActivity: () => {
        activityCalls += 1;
      },
    });
    try {
      // Initial synchronous poll never blocks; DB title is immediate, others fall back to firstPrompt
      const firstList = monitor.listSessions({ includeAll: true });
      const byConv = new Map(firstList.map((s) => [s.conversationId, s]));
      expect(byConv.get(convDbTitle)?.topicTitle).toBe('skillmoe-g1');
      expect(byConv.get(convApiExpense)?.topicTitle).toBeNull();
      expect(byConv.get(convApiExpense)?.firstPrompt).toBe('你看看能否访问到我的wps云盘的文件夹');
      expect(byConv.get(convOfflineFirst)?.firstPrompt).toBe('日记');

      // Wait for background Open API root message fetch
      const resolved = await monitor.waitForPendingTopicTitleFetches();
      expect(resolved).toBe(1);
      expect(activityCalls).toBe(1);
      // Should NOT have called API for om_db_topic_1 which already had DB topic_title
      expect(fetchedUrls.some((u) => u.includes('om_db_topic_1'))).toBe(false);
      expect(fetchedUrls.filter((u) => u.includes('tenant_access_token'))).toHaveLength(1);

      // Next poll immediately serves "报销管理" from cache
      const secondList = monitor.listSessions({ includeAll: true });
      const byConv2 = new Map(secondList.map((s) => [s.conversationId, s]));
      expect(byConv2.get(convApiExpense)?.topicTitle).toBe('报销管理');
      expect(
        resolveFeishuDisplayTitle({
          topicTitle: byConv2.get(convApiExpense)?.topicTitle,
          firstPrompt: byConv2.get(convApiExpense)?.firstPrompt,
          latestPrompt: '今天报销到账了，一共 11600',
          workspaceName: 'notes',
          hasThread: true,
        }),
      ).toBe('报销管理');
      // Recalled root message falls back cleanly to firstPrompt ("日记")
      expect(
        resolveFeishuDisplayTitle({
          topicTitle: byConv2.get(convOfflineFirst)?.topicTitle,
          firstPrompt: byConv2.get(convOfflineFirst)?.firstPrompt,
          latestPrompt: '[FEISHU SCHEDULED ALARM · 1]',
          workspaceName: 'notes',
          hasThread: true,
        }),
      ).toBe('日记');
      expect(fs.existsSync(cachePath)).toBe(true);
    } finally {
      monitor.close();
    }

    // Second instance loads disk cache synchronously with ZERO network calls
    let secondFetchCalls = 0;
    const monitor2 = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      topicTitleCachePath: cachePath,
      enableFeishuApiLookup: true,
      fetchImpl: async () => {
        secondFetchCalls += 1;
        throw new Error('offline');
      },
    });
    try {
      const listFromDisk = monitor2.listSessions({ includeAll: true });
      await monitor2.waitForPendingTopicTitleFetches();
      const expense = listFromDisk.find((s) => s.conversationId === convApiExpense);
      expect(expense?.topicTitle).toBe('报销管理');
      expect(secondFetchCalls).toBe(0);
    } finally {
      monitor2.close();
    }

    // Offline failure with no disk cache degrades gracefully without throwing
    const offlineMonitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      topicTitleCachePath: null,
      enableFeishuApiLookup: true,
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    try {
      const offlineList = offlineMonitor.listSessions({ includeAll: true });
      const resolvedOffline = await offlineMonitor.waitForPendingTopicTitleFetches();
      expect(resolvedOffline).toBe(0);
      expect(offlineList.find((s) => s.conversationId === convDbTitle)?.topicTitle).toBe('skillmoe-g1');
      expect(offlineList.find((s) => s.conversationId === convOfflineFirst)?.firstPrompt).toBe('日记');
    } finally {
      offlineMonitor.close();
    }
  });

  it('keeps real active Feishu schedules and Goals in monitoring (日记 24h alarm at 18h elapsed & skillmoe-go2 3h goal)', () => {
    const feishuDir = makeTempDir('am-feishu-active-goals-');
    const agyBaseDir = makeTempDir('am-feishu-active-agy-');
    const dataDir = path.join(feishuDir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const nowMs = Date.now();
    const eighteenHoursAgoIso = new Date(nowMs - 18 * 60 * 60 * 1000).toISOString();
    const sixHoursFromNowIso = new Date(nowMs + 6 * 60 * 60 * 1000).toISOString();
    const oneHourAgoIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
    const twoHoursFromNowIso = new Date(nowMs + 2 * 60 * 60 * 1000).toISOString();

    const diaryConvId = 'c55bf620-0bd0-4f6b-98a1-89dc012a23d1';
    const go2ConvId = 'abac1ced-ed14-4841-a353-90b2f58e31de';

    fs.writeFileSync(
      path.join(feishuDir, 'config.yaml'),
      `app:\n  db_path: ./data/feishu_agent.db\nworkspaces:\n  default: notes\n  items:\n    notes:\n      path: /tmp/notes\n`
    );

    const db = new Database(path.join(dataDir, 'feishu_agent.db'));
    db.exec(`
      CREATE TABLE chat_sessions (
        chat_id TEXT PRIMARY KEY,
        workspace_name TEXT NOT NULL,
        doc_alias TEXT NOT NULL DEFAULT '',
        agy_conversation_id TEXT,
        model_override TEXT,
        account_override TEXT,
        auto_approve_mode TEXT,
        topic_title TEXT,
        topic_root_message_id TEXT,
        updated_at TEXT NOT NULL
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
        doc_label TEXT NOT NULL DEFAULT '',
        summary TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE TABLE goal_tasks (
        goal_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        feishu_chat_id TEXT NOT NULL,
        task_kind TEXT NOT NULL,
        status TEXT NOT NULL,
        goal_prompt TEXT NOT NULL,
        interval_seconds INTEGER NOT NULL,
        max_iterations INTEGER NOT NULL DEFAULT 0,
        iteration_count INTEGER NOT NULL DEFAULT 0,
        next_run_at TEXT NOT NULL,
        last_run_at TEXT,
        last_summary TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );
    `);

    const diaryChat = 'oc_group::thread::om_diary';
    const go2Chat = 'oc_group::thread::om_go2';
    db.prepare(
      `INSERT INTO chat_sessions VALUES (?, 'notes', '', ?, NULL, NULL, NULL, ?, NULL, ?)`
    ).run(diaryChat, diaryConvId, '日记', eighteenHoursAgoIso);
    db.prepare(
      `INSERT INTO chat_sessions VALUES (?, 'notes', '', ?, NULL, NULL, NULL, ?, NULL, ?)`
    ).run(go2Chat, go2ConvId, 'skillmoe-go2', oneHourAgoIso);

    db.prepare(
      `INSERT INTO goal_tasks VALUES (?, ?, 'oc_group', 'agent_alarm', 'active', ?, 86400, 0, 5, ?, ?, ?, ?)`
    ).run(
      'alarm_diary',
      diaryChat,
      '【每晚 23:00 全自动每日日志任务】',
      sixHoursFromNowIso,
      eighteenHoursAgoIso,
      '已完成昨日日志整理。',
      eighteenHoursAgoIso
    );
    db.prepare(
      `INSERT INTO goal_tasks VALUES (?, ?, 'oc_group', 'goal', 'active', ?, 10800, 0, 2, ?, ?, ?, ?)`
    ).run(
      'goal_go2',
      go2Chat,
      'Supervise Go2 v0.3.post18 Phase 1 completion',
      twoHoursFromNowIso,
      oneHourAgoIso,
      'Phase 1 收尾中',
      oneHourAgoIso
    );
    db.close();

    // Seed idle agy DB rows (not_fully_idle=0) to confirm Feishu goal_tasks remain authoritative
    const agyDb = new Database(path.join(agyBaseDir, 'conversation_summaries.db'));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT, preview TEXT, status TEXT, not_fully_idle INTEGER,
        step_count INTEGER, last_modified_time TEXT, last_user_input_time TEXT
      );
    `);
    agyDb.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      diaryConvId, '日记', 'done', 'CASCADE_RUN_STATUS_IDLE', 0, 120, eighteenHoursAgoIso, eighteenHoursAgoIso
    );
    agyDb.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      go2ConvId, 'skillmoe-go2', 'done', 'CASCADE_RUN_STATUS_IDLE', 0, 90, oneHourAgoIso, oneHourAgoIso
    );
    agyDb.close();

    const monitor = new FeishuAgentMonitor({ feishuDir, agyBaseDir, enableFeishuApiLookup: false });
    const agyEnricher = new AgyEnricher(agyBaseDir);
    try {
      const list = monitor.listSessions({ includeAll: true, agyEnricher });
      const diary = list.find((s) => s.conversationId === diaryConvId)!;
      const go2 = list.find((s) => s.conversationId === go2ConvId)!;

      expect(diary.feishuGoalProgress?.active).toBe(true);
      expect(diary.feishuGoalProgress?.mode).toBe('schedule');
      expect(diary.feishuGoalProgress?.scheduleInfo?.intervalText).toBe('每 24h');

      expect(go2.feishuGoalProgress?.active).toBe(true);
      expect(go2.feishuGoalProgress?.mode).toBe('goal');
      expect(go2.feishuGoalProgress?.scheduleInfo?.intervalText).toBe('每 3h');

      for (const sess of [diary, go2]) {
        const agy = agyEnricher.enrich(sess.conversationId!, nowMs);
        const evalRes = evaluatePaneTransition({
          hostId: 'local',
          hostName: '本机',
          raw: {
            sessionId: '$feishu-agent',
            sessionName: 'feishu-agent',
            sessionAttached: true,
            windowId: '@feishu-agent',
            windowIndex: 1,
            windowName: '飞书对话',
            windowActive: false,
            paneId: sess.paneId,
            paneIndex: 1,
            width: 120,
            height: 40,
            windowPaneCount: 2,
            windowZoomed: false,
            active: false,
            dead: false,
            currentCommand: 'agy',
            paneTitle: sess.topicTitle ?? '飞书对话',
            currentPath: sess.workspacePath,
            pid: 0,
          },
          isAgent: true,
          agentKind: 'agy',
          conversationId: sess.conversationId,
          plainCapture: null,
          native: {
            conversationTitle: sess.topicTitle,
            status: 'CASCADE_RUN_STATUS_IDLE',
            stepCount: agy?.stepCount ?? 0,
            isRunning: false,
            isMonitoring: Boolean(sess.feishuGoalProgress?.active) || Boolean(agy?.isMonitoring),
            goalProgress: sess.feishuGoalProgress ?? agy?.goalProgress ?? null,
            lastModifiedMs: agy?.lastModifiedMs ?? sess.updatedAtMs,
            source: 'native',
          },
          prev: null,
          persisted: null,
          isInitialPoll: true,
          silenceThresholdMs: 5000,
          now: nowMs,
        });
        expect(evalRes.pane.status).toBe('monitoring');
        expect(evalRes.pane.goalProgress?.active).toBe(true);
      }
    } finally {
      monitor.close();
      agyEnricher.close();
    }
  });
});

interface MockSpawnRecord {
  command: string;
  args: string[];
  prompt: string;
  conversationId: string | null;
  child: MockChildProcess;
}

class MockChildProcess extends EventEmitter {
  public pid: number;
  public exitCode: number | null = null;
  public killed = false;
  public killSignals: Array<NodeJS.Signals | number | undefined> = [];
  public stdout = new PassThrough();
  public stderr = new PassThrough();
  public autoExitOnKill: boolean;

  constructor(pid: number, autoExitOnKill = true) {
    super();
    this.pid = pid;
    this.autoExitOnKill = autoExitOnKill;
  }

  public emitStdout(text: string): void {
    this.stdout.write(text);
  }

  public finish(code = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code, signal);
  }

  public kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = true;
    this.killSignals.push(signal);
    if (this.autoExitOnKill && this.exitCode === null) {
      this.exitCode = 143;
      this.emit('exit', 143, typeof signal === 'string' ? signal : 'SIGTERM');
    }
    return true;
  }
}

function createMockSpawner(autoExitOnKill = true): {
  spawns: MockSpawnRecord[];
  spawnImpl: typeof spawn;
} {
  const spawns: MockSpawnRecord[] = [];
  let nextPid = 41000;
  const spawnImpl = ((command: string, args: readonly string[] = []) => {
    const child = new MockChildProcess(nextPid++, autoExitOnKill);
    const argList = Array.from(args);
    const pIdx = argList.indexOf('-p');
    const prompt = pIdx >= 0 && pIdx + 1 < argList.length ? argList[pIdx + 1] : '';
    const cIdx = argList.indexOf('--conversation');
    const conversationId = cIdx >= 0 && cIdx + 1 < argList.length ? argList[cIdx + 1] : null;
    spawns.push({ command, args: argList, prompt, conversationId, child });
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  return { spawns, spawnImpl };
}

function createFullFeishuFixture(opts?: {
  queueMergeMessages?: boolean;
}): {
  feishuDir: string;
  agyBaseDir: string;
  dbPath: string;
} {
  const feishuDir = makeTempDir('am-feishu-full-');
  const agyBaseDir = makeTempDir('am-agy-full-');
  const dataDir = path.join(feishuDir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'feishu_agent.db');

  const mergeLine =
    opts?.queueMergeMessages === undefined
      ? ''
      : `  queue_merge_messages: ${opts.queueMergeMessages ? 'true' : 'false'}\n`;

  fs.writeFileSync(
    path.join(feishuDir, 'config.yaml'),
    `app:\n  db_path: "./data/feishu_agent.db"\nfeishu:\n  domain: "feishu"\n${mergeLine}workspaces:\n  default: "notes"\n  items:\n    notes:\n      path: "${feishuDir}"\n      description: "Notes"\nagy:\n  binary: "agy"\n`
  );

  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE chat_sessions (
      chat_id TEXT PRIMARY KEY,
      workspace_name TEXT NOT NULL,
      doc_alias TEXT NOT NULL DEFAULT '',
      agy_conversation_id TEXT,
      model_override TEXT,
      account_override TEXT,
      auto_approve_mode TEXT,
      topic_title TEXT,
      topic_root_message_id TEXT,
      topic_created_at TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE active_turns (
      turn_token TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      requester_open_id TEXT NOT NULL,
      workspace_name TEXT NOT NULL,
      doc_alias TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE pending_approvals (
      approval_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      requester_open_id TEXT NOT NULL DEFAULT 'ou_user_1',
      action_type TEXT NOT NULL,
      document_id TEXT NOT NULL DEFAULT '',
      doc_label TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      preview_before TEXT NOT NULL DEFAULT '',
      preview_after TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      status TEXT NOT NULL DEFAULT 'pending',
      card_message_id TEXT,
      result_message TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      actor_open_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL,
      status TEXT NOT NULL,
      detail_json TEXT NOT NULL
    );
    CREATE TABLE goal_tasks (
      goal_id TEXT PRIMARY KEY,
      task_kind TEXT NOT NULL DEFAULT 'goal',
      session_key TEXT NOT NULL,
      feishu_chat_id TEXT NOT NULL,
      requester_open_id TEXT NOT NULL DEFAULT 'ou_user_1',
      goal_prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      interval_seconds INTEGER NOT NULL DEFAULT 900,
      max_iterations INTEGER NOT NULL DEFAULT 0,
      iteration_count INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      next_run_at TEXT NOT NULL,
      last_run_at TEXT,
      last_summary TEXT NOT NULL DEFAULT '',
      last_note TEXT NOT NULL DEFAULT '',
      card_message_id TEXT,
      history_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.close();

  return { feishuDir, agyBaseDir, dbPath };
}

function createFakeHostDriver(): HostDriver {
  return {
    hostId: 'local',
    isLocal: true,
    getStatus: () => ({
      connectionState: 'connected',
      latencyMs: 2,
      lastSeenAt: Date.now(),
      errorMessage: null,
    }),
    listPanes: async () => [],
    capturePane: async () => ({ ansi: '', plain: '' }),
    sendText: async () => {},
    sendKey: async () => {},
    newWindow: async () => {},
    killPane: async () => {},
    reconnect: async () => {},
    dispose: async () => {},
  };
}

describe('Feishu queued/stacked input, instant steer & interactive card actions', () => {
  it('parses queue_merge_messages config and normalizes autoApproveMode none -> off', () => {
    const cfgDefault = parseFeishuConfigYaml('feishu:\n  domain: "feishu"\n', '/tmp/f');
    expect(cfgDefault.queueMergeMessages).toBe(true);

    const cfgFalse = parseFeishuConfigYaml(
      'feishu:\n  domain: "feishu"\n  queue_merge_messages: false\n',
      '/tmp/f'
    );
    expect(cfgFalse.queueMergeMessages).toBe(false);

    expect(normalizeFeishuAutoApproveMode('none')).toBe('off');
    expect(normalizeFeishuAutoApproveMode('NONE')).toBe('off');
    expect(normalizeFeishuAutoApproveMode('off')).toBe('off');
    expect(normalizeFeishuAutoApproveMode('move')).toBe('move');
    expect(normalizeFeishuAutoApproveMode('all')).toBe('all');
    expect(normalizeFeishuAutoApproveMode('on')).toBe('all');
    expect(normalizeFeishuAutoApproveMode(null)).toBeNull();
    expect(normalizeFeishuAutoApproveMode('  ')).toBeNull();

    expect(formatMergedQueuedMessages(['只有一条'])).toBe('只有一条');
    expect(formatMergedQueuedMessages(['第一条', '第二条'])).toBe(
      '（以下为连续发送的 2 条补充消息，请一并处理）\n\n[1] 第一条\n\n[2] 第二条'
    );

    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture();
    const chatId = 'oc_norm::thread::om_norm';
    const paneId = makeFeishuPaneId(chatId);
    const nowIso = new Date().toISOString();
    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, auto_approve_mode, updated_at)
       VALUES (?, 'notes', '', 'conv-norm-1', 'none', ?)`
    ).run(chatId, nowIso);
    db.close();

    const monitor = new FeishuAgentMonitor({ feishuDir, agyBaseDir, enableFeishuApiLookup: false });
    try {
      // Legacy 'none' read from SQLite is normalized to 'off'
      expect(monitor.findSessionByPaneId(paneId)?.meta.autoApproveMode).toBe('off');

      // Updating with 'none' persists 'off' in SQLite
      const updated = monitor.updateSession(paneId, { autoApproveMode: 'none' });
      expect(updated.meta.autoApproveMode).toBe('off');

      const verifyDb = new Database(dbPath, { readonly: true });
      const row = verifyDb
        .prepare(`SELECT auto_approve_mode FROM chat_sessions WHERE chat_id = ?`)
        .get(chatId) as { auto_approve_mode: string | null };
      verifyDb.close();
      expect(row.auto_approve_mode).toBe('off');
    } finally {
      monitor.close();
    }
  });

  it('queues messages while running, merges consecutive plain messages (stopping before slash commands), drains on normal exit, and preserves queue on manual cancel', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture({ queueMergeMessages: true });
    const chatId = 'oc_q::thread::om_q1';
    const paneId = makeFeishuPaneId(chatId);
    const convId = 'conv-queue-1';
    const nowIso = new Date().toISOString();

    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, updated_at)
       VALUES (?, 'notes', '', ?, ?)`
    ).run(chatId, convId, nowIso);
    db.close();

    const { spawns, spawnImpl } = createMockSpawner(true);
    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      spawnImpl,
    });

    try {
      // Turn 1 starts immediately
      const r1 = await monitor.sendFollowUpMessage(paneId, '首轮任务');
      expect(r1.queued).toBe(false);
      expect(r1.queueLength).toBe(0);
      expect(r1.steered).toBe(false);
      expect(spawns).toHaveLength(1);
      expect(spawns[0].prompt).toBe('首轮任务');
      expect(spawns[0].conversationId).toBe(convId);

      // While Turn 1 is running, follow-ups queue cleanly (NO error)
      const r2 = await monitor.sendFollowUpMessage(paneId, '补充点 A');
      const r3 = await monitor.sendFollowUpMessage(paneId, '补充点 B');
      const r4 = await monitor.sendFollowUpMessage(paneId, '/compact 保留关键结论');
      const r5 = await monitor.sendFollowUpMessage(paneId, '压缩后再查 GPU');
      expect(r2).toMatchObject({ queued: true, queueLength: 1, steered: false });
      expect(r3).toMatchObject({ queued: true, queueLength: 2, steered: false });
      expect(r4).toMatchObject({ queued: true, queueLength: 3, steered: false });
      expect(r5).toMatchObject({ queued: true, queueLength: 4, steered: false });
      expect(spawns).toHaveLength(1);

      const runningSnap = monitor.findSessionByPaneId(paneId)!;
      expect(runningSnap.meta.isWebRunningTurn).toBe(true);
      expect(runningSnap.meta.canCancelTurn).toBe(true);
      expect(runningSnap.meta.canSteerQueue).toBe(true);
      expect(runningSnap.meta.queueMergeEnabled).toBe(true);
      expect(runningSnap.meta.queuedMessages.map((q) => q.text)).toEqual([
        '补充点 A',
        '补充点 B',
        '/compact 保留关键结论',
        '压缩后再查 GPU',
      ]);

      // Normal exit of Turn 1 auto-drains merged batch [补充点 A, 补充点 B], stopping before slash command
      spawns[0].child.finish(0);
      expect(spawns).toHaveLength(2);
      expect(spawns[1].conversationId).toBe(convId);
      expect(spawns[1].prompt).toBe(
        '（以下为连续发送的 2 条补充消息，请一并处理）\n\n[1] 补充点 A\n\n[2] 补充点 B'
      );
      expect(monitor.getQueuedMessages(paneId).map((q) => q.text)).toEqual([
        '/compact 保留关键结论',
        '压缩后再查 GPU',
      ]);

      // Normal exit of Turn 2 drains slash command alone (not merged with next plain message)
      spawns[1].child.finish(0);
      expect(spawns).toHaveLength(3);
      expect(spawns[2].prompt).toBe('/compact 保留关键结论');
      expect(monitor.getQueuedMessages(paneId).map((q) => q.text)).toEqual(['压缩后再查 GPU']);

      // Manual cancel on Turn 3 MUST NOT auto-drain the remaining queued message!
      const cancelled = await monitor.cancelRunningTurn(paneId);
      expect(cancelled).toBe(true);
      expect(spawns[2].child.killSignals).toEqual(['SIGTERM']);
      expect(spawns).toHaveLength(3);

      const afterCancelSnap = monitor.findSessionByPaneId(paneId)!;
      expect(afterCancelSnap.meta.isWebRunningTurn).toBe(false);
      expect(afterCancelSnap.meta.canCancelTurn).toBe(false);
      expect(afterCancelSnap.meta.canSteerQueue).toBe(true);
      expect(afterCancelSnap.meta.queuedMessages.map((q) => q.text)).toEqual(['压缩后再查 GPU']);

      // Explicit queue_steer while idle drains the preserved queue cleanly
      const steerRes = await monitor.steerQueuedMessages(paneId);
      expect(steerRes.ok).toBe(true);
      expect(spawns).toHaveLength(4);
      expect(spawns[3].prompt).toBe('压缩后再查 GPU');
      expect(monitor.getQueuedMessages(paneId)).toEqual([]);
      spawns[3].child.finish(0);
    } finally {
      monitor.close();
    }
  });

  it('drains queued messages one-by-one when queue_merge_messages is false', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture({ queueMergeMessages: false });
    const chatId = 'oc_nomerge::thread::om_nm';
    const paneId = makeFeishuPaneId(chatId);
    const nowIso = new Date().toISOString();

    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, updated_at)
       VALUES (?, 'notes', '', 'conv-nm-1', ?)`
    ).run(chatId, nowIso);
    db.close();

    const { spawns, spawnImpl } = createMockSpawner(true);
    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      spawnImpl,
    });
    try {
      await monitor.sendFollowUpMessage(paneId, 't1');
      await monitor.sendFollowUpMessage(paneId, 't2');
      await monitor.sendFollowUpMessage(paneId, 't3');
      expect(monitor.findSessionByPaneId(paneId)?.meta.queueMergeEnabled).toBe(false);

      spawns[0].child.finish(0);
      expect(spawns).toHaveLength(2);
      expect(spawns[1].prompt).toBe('t2');
      expect(monitor.getQueuedMessages(paneId).map((q) => q.text)).toEqual(['t3']);

      spawns[1].child.finish(0);
      expect(spawns).toHaveLength(3);
      expect(spawns[2].prompt).toBe('t3');
      expect(monitor.getQueuedMessages(paneId)).toEqual([]);
    } finally {
      monitor.close();
    }
  });

  it('supports queue_steer (waiting for init conversationId before killing), mode=steer, queue_remove, and queue_clear', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture({ queueMergeMessages: true });
    const chatId = 'oc_steer::thread::om_st';
    const paneId = makeFeishuPaneId(chatId);
    const nowIso = new Date().toISOString();

    // Brand-new session (conversationId is NULL initially)
    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, updated_at)
       VALUES (?, 'notes', '', NULL, ?)`
    ).run(chatId, nowIso);
    db.close();

    const { spawns, spawnImpl } = createMockSpawner(true);
    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      spawnImpl,
    });

    try {
      await monitor.sendFollowUpMessage(paneId, '初始任务');
      expect(spawns).toHaveLength(1);
      expect(spawns[0].conversationId).toBeNull();

      await monitor.sendFollowUpMessage(paneId, '不要这条');
      await monitor.sendFollowUpMessage(paneId, '插话目标');
      const queued = monitor.getQueuedMessages(paneId);
      expect(queued).toHaveLength(2);

      // Remove first queued item
      const rmRes = await monitor.handleCardAction(paneId, {
        kind: 'queue',
        action: 'queue_remove',
        itemId: queued[0].id,
      });
      expect(rmRes.ok).toBe(true);
      expect(monitor.getQueuedMessages(paneId).map((q) => q.text)).toEqual(['插话目标']);

      // Trigger steer BEFORE init event: waits until conversation_id is captured
      const steerRes = await monitor.handleCardAction(paneId, {
        kind: 'queue',
        action: 'queue_steer',
      });
      expect(steerRes.ok).toBe(true);
      expect(steerRes.toastType).toBe('success');
      expect(spawns[0].child.killed).toBe(false);

      // Emit init JSON line -> immediately captures convId, kills Turn 1, and spawns Turn 2 on preserved convId
      spawns[0].child.emitStdout(`${JSON.stringify({ conversation_id: 'conv-captured-99' })}\n`);
      expect(spawns[0].child.killSignals).toEqual(['SIGTERM']);
      expect(spawns).toHaveLength(2);
      expect(spawns[1].conversationId).toBe('conv-captured-99');
      expect(spawns[1].prompt).toBe('插话目标');

      // Direct mode: 'steer' on running turn with known conversationId interrupts immediately
      const directSteer = await monitor.sendFollowUpMessage(paneId, '立即改查 B', { mode: 'steer' });
      expect(directSteer.steered).toBe(true);
      expect(spawns[1].child.killSignals).toEqual(['SIGTERM']);
      expect(spawns).toHaveLength(3);
      expect(spawns[2].conversationId).toBe('conv-captured-99');
      expect(spawns[2].prompt).toBe('立即改查 B');

      // Enqueue two items and clear queue
      await monitor.sendFollowUpMessage(paneId, '待清空 1');
      await monitor.sendFollowUpMessage(paneId, '待清空 2');
      expect(monitor.getQueuedMessages(paneId)).toHaveLength(2);

      const clearRes = await monitor.handleCardAction(paneId, {
        kind: 'queue',
        action: 'queue_clear',
      });
      expect(clearRes.ok).toBe(true);
      expect(clearRes.toastType).toBe('success');
      expect(monitor.getQueuedMessages(paneId)).toEqual([]);
    } finally {
      monitor.close();
    }
  });

  it('queues messages while Feishu-side turn is active and auto-drains once active_turns clears', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture({ queueMergeMessages: true });
    const chatId = 'oc_factive::thread::om_fa';
    const paneId = makeFeishuPaneId(chatId);
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();

    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, updated_at)
       VALUES (?, 'notes', '', 'conv-fa-1', ?)`
    ).run(chatId, nowIso);
    db.prepare(
      `INSERT INTO active_turns (turn_token, chat_id, requester_open_id, workspace_name, doc_alias, created_at, expires_at)
       VALUES ('turn_feishu_1', ?, 'ou_user_1', 'notes', '', ?, ?)`
    ).run(chatId, nowIso, futureIso);
    db.close();

    const { spawns, spawnImpl } = createMockSpawner(true);
    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      spawnImpl,
      queueWatchIntervalMs: 35,
    });

    try {
      const r1 = await monitor.sendFollowUpMessage(paneId, '等飞书说完看这个');
      const r2 = await monitor.sendFollowUpMessage(paneId, '再补一句');
      expect(r1).toMatchObject({ queued: true, queueLength: 1, steered: false });
      expect(r2).toMatchObject({ queued: true, queueLength: 2, steered: false });
      expect(spawns).toHaveLength(0);

      const snap = monitor.findSessionByPaneId(paneId)!;
      expect(snap.meta.isFeishuActiveTurn).toBe(true);
      expect(snap.meta.canCancelTurn).toBe(false);
      expect(snap.meta.canSteerQueue).toBe(false);

      // Clicking queue_steer while Feishu turn owns the session returns friendly info toast
      const steerInfo = await monitor.handleCardAction(paneId, {
        kind: 'queue',
        action: 'queue_steer',
      });
      expect(steerInfo.ok).toBe(true);
      expect(steerInfo.toastType).toBe('info');
      expect(spawns).toHaveLength(0);

      // Release Feishu active turn -> watcher automatically drains merged queue
      const releaseDb = new Database(dbPath);
      releaseDb.prepare(`DELETE FROM active_turns WHERE turn_token = 'turn_feishu_1'`).run();
      releaseDb.close();

      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(spawns).toHaveLength(1);
      expect(spawns[0].conversationId).toBe('conv-fa-1');
      expect(spawns[0].prompt).toBe(
        '（以下为连续发送的 2 条补充消息，请一并处理）\n\n[1] 等飞书说完看这个\n\n[2] 再补一句'
      );
      expect(monitor.getQueuedMessages(paneId)).toEqual([]);
    } finally {
      monitor.close();
    }
  });

  it('exposes both active and paused goals with lastNote & phaseHistoryCount without marking paused-only panes as monitoring, and executes goal card actions', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture();
    const chatA = 'oc_goals::thread::om_ga';
    const chatB = 'oc_goals::thread::om_gb';
    const paneA = makeFeishuPaneId(chatA);
    const paneB = makeFeishuPaneId(chatB);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const futureIso = new Date(nowMs + 3600_000).toISOString();

    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, topic_title, updated_at)
       VALUES (?, 'notes', '', 'conv-ga', '活跃目标会话', ?)`
    ).run(chatA, nowIso);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, topic_title, updated_at)
       VALUES (?, 'notes', '', 'conv-gb', '暂停目标会话', ?)`
    ).run(chatB, nowIso);

    db.prepare(
      `INSERT INTO goal_tasks (
        goal_id, task_kind, session_key, feishu_chat_id, requester_open_id, goal_prompt,
        status, interval_seconds, max_iterations, iteration_count, consecutive_failures,
        next_run_at, last_run_at, last_summary, last_note, card_message_id, history_json, created_at, updated_at
      ) VALUES (?, 'goal', ?, 'oc_goals', 'ou_1', ?, 'active', 900, 10, 2, 0, ?, ?, '第2轮正常', '持续观察', 'om_card_a', ?, ?, ?)`
    ).run(
      'goal_active_1',
      chatA,
      '盯紧训练 A',
      futureIso,
      nowIso,
      JSON.stringify([{ iter: 1 }, { iter: 2 }]),
      nowIso,
      nowIso
    );
    db.prepare(
      `INSERT INTO goal_tasks (
        goal_id, task_kind, session_key, feishu_chat_id, requester_open_id, goal_prompt,
        status, interval_seconds, max_iterations, iteration_count, consecutive_failures,
        next_run_at, last_run_at, last_summary, last_note, card_message_id, history_json, created_at, updated_at
      ) VALUES (?, 'goal', ?, 'oc_goals', 'ou_1', ?, 'paused', 1800, 0, 4, 0, ?, ?, '阶段 4 暂停', '等待人工确认', 'om_card_b', ?, ?, ?)`
    ).run(
      'goal_paused_1',
      chatB,
      '盯紧训练 B',
      futureIso,
      nowIso,
      JSON.stringify([{ iter: 1 }, { iter: 2 }, { iter: 3 }]),
      nowIso,
      nowIso
    );
    db.close();

    const helperCalls: FeishuCardActionHelperPayload[] = [];
    const { spawns, spawnImpl } = createMockSpawner(true);
    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      spawnImpl,
      cardActionHelperRunner: async (payload) => {
        helperCalls.push(payload);
        return { ok: true, toastType: 'info', message: 'patched' };
      },
    });

    try {
      const snapA = monitor.findSessionByPaneId(paneA)!;
      const snapB = monitor.findSessionByPaneId(paneB)!;

      // Active goal appears and produces active GoalProgress
      expect(snapA.meta.activeGoals).toHaveLength(1);
      expect(snapA.meta.activeGoals[0]).toMatchObject({
        goalId: 'goal_active_1',
        status: 'active',
        lastNote: '持续观察',
        phaseHistoryCount: 2,
      });
      expect(snapA.feishuGoalProgress?.active).toBe(true);

      // Paused goal ALSO appears in meta.activeGoals, but feishuGoalProgress is NULL -> pane is NOT monitoring!
      expect(snapB.meta.activeGoals).toHaveLength(1);
      expect(snapB.meta.activeGoals[0]).toMatchObject({
        goalId: 'goal_paused_1',
        status: 'paused',
        lastNote: '等待人工确认',
        phaseHistoryCount: 3,
      });
      expect(snapB.feishuGoalProgress).toBeNull();

      const pausedEval = evaluatePaneTransition({
        hostId: 'local',
        hostName: '本机',
        raw: {
          sessionId: '$feishu-agent',
          sessionName: 'feishu-agent',
          sessionAttached: true,
          windowId: '@feishu-agent',
          windowIndex: 1,
          windowName: '飞书对话',
          windowActive: false,
          paneId: paneB,
          paneIndex: 2,
          width: 120,
          height: 40,
          windowPaneCount: 2,
          windowZoomed: false,
          active: false,
          dead: false,
          currentCommand: 'agy',
          paneTitle: '暂停目标会话',
          currentPath: feishuDir,
          pid: 0,
        },
        isAgent: true,
        agentKind: 'agy',
        conversationId: 'conv-gb',
        plainCapture: null,
        native: {
          conversationTitle: '暂停目标会话',
          status: 'CASCADE_RUN_STATUS_IDLE',
          stepCount: 5,
          isRunning: false,
          isMonitoring: Boolean(snapB.feishuGoalProgress?.active),
          goalProgress: snapB.feishuGoalProgress,
          lastModifiedMs: nowMs,
          source: 'native',
        },
        prev: null,
        persisted: null,
        isInitialPoll: true,
        silenceThresholdMs: 4000,
        now: nowMs,
      });
      expect(pausedEval.pane.status).not.toBe('monitoring');

      // Cross-session ownership check fails cleanly
      const crossOwner = await monitor.handleCardAction(paneA, {
        kind: 'goal',
        action: 'goal_resume',
        goalId: 'goal_paused_1',
      });
      expect(crossOwner.ok).toBe(false);
      expect(crossOwner.toastType).toBe('error');

      // goal_pause on active goal
      const pauseRes = await monitor.handleCardAction(paneA, {
        kind: 'goal',
        action: 'goal_pause',
        goalId: 'goal_active_1',
      });
      expect(pauseRes).toMatchObject({ ok: true, toastType: 'info', updatedStatus: 'paused' });
      const afterPauseA = monitor.findSessionByPaneId(paneA)!;
      expect(afterPauseA.meta.activeGoals[0].status).toBe('paused');
      expect(afterPauseA.meta.activeGoals[0].lastNote).toBe('已在 Agent Monitor 暂停监督');
      expect(afterPauseA.feishuGoalProgress).toBeNull();
      expect(helperCalls.some((c) => c.op === 'patch_goal_card' && c.goalId === 'goal_active_1')).toBe(
        true
      );

      // goal_resume on paused goal
      const resumeRes = await monitor.handleCardAction(paneA, {
        kind: 'goal',
        action: 'goal_resume',
        goalId: 'goal_active_1',
      });
      expect(resumeRes).toMatchObject({ ok: true, toastType: 'success', updatedStatus: 'active' });
      const afterResumeA = monitor.findSessionByPaneId(paneA)!;
      expect(afterResumeA.meta.activeGoals[0].status).toBe('active');
      expect(afterResumeA.meta.activeGoals[0].lastNote).toBe('已在 Agent Monitor 恢复监督');
      expect(afterResumeA.feishuGoalProgress?.active).toBe(true);

      // goal_now on paused goal reactivates & schedules immediately
      const nowRes = await monitor.handleCardAction(paneB, {
        kind: 'goal',
        action: 'goal_now',
        goalId: 'goal_paused_1',
      });
      expect(nowRes).toMatchObject({ ok: true, toastType: 'info', updatedStatus: 'active' });
      const afterNowB = monitor.findSessionByPaneId(paneB)!;
      expect(afterNowB.meta.activeGoals[0].status).toBe('active');
      expect(afterNowB.meta.activeGoals[0].lastNote).toBe('已在 Agent Monitor 触发立即巡检');
      expect((afterNowB.meta.activeGoals[0].nextRunAt ?? 0) <= Date.now() + 2000).toBe(true);

      // goal_stop cancels active web turn cleanly and removes goal from activeGoals (DB status = 'cancelled')
      await monitor.sendFollowUpMessage(paneA, '巡检中');
      expect(spawns).toHaveLength(1);
      const stopRes = await monitor.handleCardAction(paneA, {
        kind: 'goal',
        action: 'goal_stop',
        goalId: 'goal_active_1',
      });
      expect(stopRes).toMatchObject({ ok: true, toastType: 'info', updatedStatus: 'cancelled' });
      expect(spawns[0].child.killSignals).toEqual(['SIGTERM']);
      expect(monitor.findSessionByPaneId(paneA)!.meta.activeGoals).toEqual([]);

      const checkDb = new Database(dbPath, { readonly: true });
      const stoppedRow = checkDb
        .prepare(`SELECT status, last_note FROM goal_tasks WHERE goal_id = 'goal_active_1'`)
        .get() as { status: string; last_note: string };
      checkDb.close();
      expect(stoppedRow.status).toBe('cancelled');
      expect(stoppedRow.last_note).toBe('已在 Agent Monitor 停止目标');
    } finally {
      monitor.close();
    }
  });

  it('exposes approval previews and enforces CAS idempotency, ownership, expiry, and batch execution for approval card actions', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture();
    const chatA = 'oc_apr::thread::om_aa';
    const chatB = 'oc_apr::thread::om_ab';
    const paneA = makeFeishuPaneId(chatA);
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();
    const pastIso = new Date(Date.now() - 60_000).toISOString();

    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, updated_at)
       VALUES (?, 'notes', '', 'conv-aa', ?)`
    ).run(chatA, nowIso);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, updated_at)
       VALUES (?, 'notes', '', 'conv-ab', ?)`
    ).run(chatB, nowIso);

    const insertApproval = db.prepare(
      `INSERT INTO pending_approvals (
        approval_id, chat_id, requester_open_id, action_type, document_id, doc_label,
        summary, preview_before, preview_after, payload_json, status, card_message_id,
        result_message, created_at, expires_at, updated_at
      ) VALUES (?, ?, 'ou_1', ?, ?, ?, ?, ?, ?, '{}', 'pending', ?, NULL, ?, ?, ?)`
    );
    insertApproval.run(
      'apr_ok_1',
      chatA,
      'replace_block',
      'doc_111',
      '周报',
      '替换第 2 段',
      '旧内容 A',
      '新内容 A',
      'om_apr_card_1',
      nowIso,
      futureIso,
      nowIso
    );
    insertApproval.run(
      'apr_cancel_1',
      chatA,
      'delete_blocks',
      'doc_222',
      '计划表',
      '删除第 5 段',
      '待删除段落',
      '',
      'om_apr_card_2',
      nowIso,
      futureIso,
      nowIso
    );
    insertApproval.run(
      'apr_batch_1',
      chatA,
      'move_drive_file',
      'file_1',
      '实验记录 1',
      '移动到归档目录',
      '/root/a',
      '/archive/a',
      'om_batch_card',
      nowIso,
      futureIso,
      nowIso
    );
    insertApproval.run(
      'apr_batch_2',
      chatA,
      'move_drive_file',
      'file_2',
      '实验记录 2',
      '移动到归档目录',
      '/root/b',
      '/archive/b',
      'om_batch_card',
      nowIso,
      futureIso,
      nowIso
    );
    insertApproval.run(
      'apr_fail_oauth',
      chatA,
      'replace_block',
      'doc_333',
      '设计文档',
      '修改标题',
      'Old',
      'New',
      null,
      nowIso,
      futureIso,
      nowIso
    );
    insertApproval.run(
      'apr_expired',
      chatA,
      'replace_block',
      'doc_444',
      '过期文档',
      '已超时修改',
      'Old',
      'New',
      null,
      nowIso,
      pastIso,
      nowIso
    );
    insertApproval.run(
      'apr_other_chat',
      chatB,
      'delete_drive_file',
      'file_other',
      '其他会话文件',
      '删除其他会话文件',
      '',
      '',
      null,
      nowIso,
      futureIso,
      nowIso
    );
    db.close();

    const executedCalls: FeishuCardActionHelperPayload[] = [];
    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      cardActionHelperRunner: async (payload): Promise<FeishuCardActionHelperResult> => {
        executedCalls.push(payload);
        if (payload.op === 'execute_approved') {
          if (payload.approvalIds?.includes('apr_fail_oauth')) {
            return {
              ok: false,
              toastType: 'error',
              message: '执行失败：OAuth token expired，请重新授权',
              items: [
                {
                  approvalId: 'apr_fail_oauth',
                  ok: false,
                  status: 'failed',
                  message: '执行失败：OAuth token expired，请重新授权',
                },
              ],
            };
          }
          return {
            ok: true,
            toastType: 'success',
            message: '已更新文档块。',
            items: (payload.approvalIds ?? []).map((id) => ({
              approvalId: id,
              ok: true,
              status: 'executed',
              message: `已执行 ${id}`,
            })),
          };
        }
        return { ok: true, toastType: 'info', message: 'patched' };
      },
    });

    try {
      // Metadata exposes documentId, previewBefore, previewAfter (and hides expired row)
      const snapA = monitor.findSessionByPaneId(paneA)!;
      const apr1 = snapA.meta.pendingApprovals.find((a) => a.approvalId === 'apr_ok_1');
      expect(apr1).toMatchObject({
        approvalId: 'apr_ok_1',
        documentId: 'doc_111',
        previewBefore: '旧内容 A',
        previewAfter: '新内容 A',
      });
      expect(snapA.meta.pendingApprovals.some((a) => a.approvalId === 'apr_expired')).toBe(false);

      // Cross-session ownership rejection (single & batch)
      const foreignSingle = await monitor.handleCardAction(paneA, {
        kind: 'approval',
        action: 'cancel',
        approvalId: 'apr_other_chat',
      });
      expect(foreignSingle).toMatchObject({ ok: false, toastType: 'error' });

      const foreignBatch = await monitor.handleCardAction(paneA, {
        kind: 'approval_batch',
        action: 'approve_batch',
        approvalIds: ['apr_batch_1', 'apr_other_chat'],
      });
      expect(foreignBatch).toMatchObject({ ok: false, toastType: 'error' });
      expect(executedCalls).toHaveLength(0);

      // Single cancel + idempotent repeat cancel
      const cancel1 = await monitor.handleCardAction(paneA, {
        kind: 'approval',
        action: 'cancel',
        approvalId: 'apr_cancel_1',
      });
      expect(cancel1).toMatchObject({ ok: true, toastType: 'info', updatedStatus: 'cancelled' });

      const cancelRepeat = await monitor.handleCardAction(paneA, {
        kind: 'approval',
        action: 'cancel',
        approvalId: 'apr_cancel_1',
      });
      expect(cancelRepeat).toMatchObject({
        ok: false,
        toastType: 'warning',
        updatedStatus: 'cancelled',
      });

      // Single approve + CAS idempotency (2nd approve does NOT re-invoke helper)
      const approve1 = await monitor.handleCardAction(paneA, {
        kind: 'approval',
        action: 'approve',
        approvalId: 'apr_ok_1',
      });
      expect(approve1).toMatchObject({ ok: true, toastType: 'success', updatedStatus: 'executed' });
      const execCallsAfterFirst = executedCalls.filter((c) => c.op === 'execute_approved').length;
      expect(execCallsAfterFirst).toBe(1);

      const approveRepeat = await monitor.handleCardAction(paneA, {
        kind: 'approval',
        action: 'approve',
        approvalId: 'apr_ok_1',
      });
      expect(approveRepeat).toMatchObject({
        ok: false,
        toastType: 'warning',
        updatedStatus: 'executed',
      });
      expect(executedCalls.filter((c) => c.op === 'execute_approved')).toHaveLength(1);

      // Expired approval returns clean warning without calling helper
      const expiredRes = await monitor.handleCardAction(paneA, {
        kind: 'approval',
        action: 'approve',
        approvalId: 'apr_expired',
      });
      expect(expiredRes).toMatchObject({
        ok: false,
        toastType: 'warning',
        updatedStatus: 'expired',
      });
      expect(executedCalls.filter((c) => c.op === 'execute_approved')).toHaveLength(1);

      // OAuth failure marks approval failed and returns error toast
      const failedRes = await monitor.handleCardAction(paneA, {
        kind: 'approval',
        action: 'approve',
        approvalId: 'apr_fail_oauth',
      });
      expect(failedRes).toMatchObject({ ok: false, toastType: 'error', updatedStatus: 'failed' });
      expect(failedRes.message).toContain('OAuth');

      // Batch approve across 2 pending items + 1 already-resolved item
      const batchApprove = await monitor.handleCardAction(paneA, {
        kind: 'approval_batch',
        action: 'approve_batch',
        approvalIds: ['apr_batch_1', 'apr_batch_2', 'apr_ok_1'],
      });
      expect(batchApprove).toMatchObject({
        ok: true,
        toastType: 'success',
        updatedStatus: 'executed',
      });

      // Verify audit logs written for cancel & executions
      const verifyDb = new Database(dbPath, { readonly: true });
      const audits = verifyDb.prepare(`SELECT action, status FROM audit_logs`).all() as Array<{
        action: string;
        status: string;
      }>;
      const otherStillPending = verifyDb
        .prepare(`SELECT status FROM pending_approvals WHERE approval_id = 'apr_other_chat'`)
        .get() as { status: string };
      verifyDb.close();
      expect(otherStillPending.status).toBe('pending');
      expect(audits.some((a) => a.action === 'approval_cancel' && a.status === 'cancelled')).toBe(
        true
      );
      expect(audits.some((a) => a.action === 'execute_replace_block' && a.status === 'executed')).toBe(
        true
      );
      expect(audits.some((a) => a.action === 'execute_replace_block' && a.status === 'failed')).toBe(
        true
      );
    } finally {
      monitor.close();
    }

    // Missing Python helper returns clean error toast and leaves pending row untouched
    const db2 = new Database(dbPath);
    db2.prepare(
      `INSERT INTO pending_approvals (
        approval_id, chat_id, requester_open_id, action_type, document_id, doc_label,
        summary, preview_before, preview_after, payload_json, status, created_at, expires_at, updated_at
      ) VALUES ('apr_no_py', ?, 'ou_1', 'replace_block', 'doc_x', '文档 X', '改标题', 'a', 'b', '{}', 'pending', ?, ?, ?)`
    ).run(chatA, nowIso, futureIso, nowIso);
    db2.close();

    const noPyMonitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
    });
    try {
      const noPyRes = await noPyMonitor.handleCardAction(paneA, {
        kind: 'approval',
        action: 'approve',
        approvalId: 'apr_no_py',
      });
      expect(noPyRes.ok).toBe(false);
      expect(noPyRes.toastType).toBe('error');

      const checkDb = new Database(dbPath, { readonly: true });
      const row = checkDb
        .prepare(`SELECT status FROM pending_approvals WHERE approval_id = 'apr_no_py'`)
        .get() as { status: string };
      checkDb.close();
      expect(row.status).toBe('pending');
    } finally {
      noPyMonitor.close();
    }
  });

  it('serves /send (never 409), /card-action, /cancel, and ETag-updating /transcript via Fastify routes', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture({ queueMergeMessages: true });
    const appDataDir = makeTempDir('am-route-data-');
    const chatId = 'oc_route::thread::om_rt';
    const paneId = makeFeishuPaneId(chatId);
    const paneKey = `local::${paneId}`;
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3600_000).toISOString();

    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, topic_title, updated_at)
       VALUES (?, 'notes', '', 'conv-rt-1', '路由集成测试', ?)`
    ).run(chatId, nowIso);
    db.prepare(
      `INSERT INTO pending_approvals (
        approval_id, chat_id, requester_open_id, action_type, document_id, doc_label,
        summary, preview_before, preview_after, payload_json, status, created_at, expires_at, updated_at
      ) VALUES ('apr_rt_1', ?, 'ou_1', 'replace_block', 'doc_rt', '周报', '修改结论', 'before', 'after', '{}', 'pending', ?, ?, ?)`
    ).run(chatId, nowIso, futureIso, nowIso);
    db.prepare(
      `INSERT INTO goal_tasks (
        goal_id, task_kind, session_key, feishu_chat_id, requester_open_id, goal_prompt,
        status, interval_seconds, max_iterations, iteration_count, next_run_at, last_summary, last_note, created_at, updated_at
      ) VALUES ('goal_rt_1', 'goal', ?, 'oc_route', 'ou_1', '盯紧任务', 'active', 600, 0, 1, ?, 'ok', '', ?, ?)`
    ).run(chatId, futureIso, nowIso, nowIso);
    db.close();

    const { spawns, spawnImpl } = createMockSpawner(true);
    const feishuMonitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      spawnImpl,
    });
    const appDb = new AppDatabase({
      dataDir: appDataDir,
      defaultPollIntervalMs: 1500,
      defaultSilenceThresholdMs: 4500,
    });
    const auth = new AuthService({ dataDir: appDataDir, envPassword: 'secret' });
    const monitor = new MonitorEngine({
      db: appDb,
      dataDir: appDataDir,
      localDriver: createFakeHostDriver(),
      agyEnricher: new AgyEnricher(agyBaseDir),
      feishuMonitor,
    });
    await monitor.pollHost('local');

    const bundle = await createServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        dataDir: appDataDir,
        trustProxy: false,
        envPassword: 'secret',
        envSessionSecret: '',
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(appDataDir, 'nonexistent-web-dist'),
      },
      auth,
      monitor,
    });

    try {
      const cookieHeader = `${SESSION_COOKIE_NAME}=${auth.createSessionToken()}`;
      const encKey = encodeURIComponent(paneKey);

      // 1st send starts running turn
      const send1 = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/send`,
        headers: { cookie: cookieHeader },
        payload: { text: '开始执行' },
      });
      expect(send1.statusCode).toBe(200);
      expect(send1.json()).toMatchObject({
        ok: true,
        delivery: 'headless',
        paneKey,
        queued: false,
        queueLength: 0,
        steered: false,
      });

      // 2nd send while running queues cleanly (HTTP 200, NEVER 409)
      const send2 = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/send`,
        headers: { cookie: cookieHeader },
        payload: { text: '排队消息 1', mode: 'queue' },
      });
      expect(send2.statusCode).toBe(200);
      expect(send2.json()).toMatchObject({
        ok: true,
        delivery: 'headless',
        paneKey,
        queued: true,
        queueLength: 1,
        steered: false,
      });

      // Transcript returns queuedMessages + previews + ETag
      const tr1 = await bundle.app.inject({
        method: 'GET',
        url: `/api/feishu/sessions/${encKey}/transcript`,
        headers: { cookie: cookieHeader },
      });
      expect(tr1.statusCode).toBe(200);
      const etag1 = tr1.headers.etag as string;
      const tr1Body = tr1.json();
      expect(tr1Body.feishuMeta.queuedMessages).toHaveLength(1);
      expect(tr1Body.feishuMeta.pendingApprovals[0]).toMatchObject({
        approvalId: 'apr_rt_1',
        documentId: 'doc_rt',
        previewBefore: 'before',
        previewAfter: 'after',
      });

      // Card action: pause goal
      const pauseRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/card-action`,
        headers: { cookie: cookieHeader },
        payload: { kind: 'goal', action: 'goal_pause', goalId: 'goal_rt_1' },
      });
      expect(pauseRes.statusCode).toBe(200);
      expect(pauseRes.json()).toMatchObject({
        ok: true,
        toastType: 'info',
        updatedStatus: 'paused',
      });

      // Card action: cancel approval
      const cancelApr = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/card-action`,
        headers: { cookie: cookieHeader },
        payload: { kind: 'approval', action: 'cancel', approvalId: 'apr_rt_1' },
      });
      expect(cancelApr.statusCode).toBe(200);
      expect(cancelApr.json()).toMatchObject({
        ok: true,
        toastType: 'info',
        updatedStatus: 'cancelled',
      });

      // Transcript ETag changed & reflects paused goal + empty pendingApprovals
      const tr2 = await bundle.app.inject({
        method: 'GET',
        url: `/api/feishu/sessions/${encKey}/transcript`,
        headers: { cookie: cookieHeader, 'if-none-match': etag1 },
      });
      expect(tr2.statusCode).toBe(200);
      expect(tr2.headers.etag).not.toBe(etag1);
      const tr2Body = tr2.json();
      expect(tr2Body.feishuMeta.activeGoals[0].status).toBe('paused');
      expect(tr2Body.feishuMeta.pendingApprovals).toEqual([]);

      // Cancel turn does NOT drain queued message
      const cancelTurn = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/cancel`,
        headers: { cookie: cookieHeader },
      });
      expect(cancelTurn.statusCode).toBe(200);
      expect(cancelTurn.json()).toEqual({ ok: true, cancelled: true });
      expect(spawns).toHaveLength(1);

      // Queue clear via card-action
      const clearQueue = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/card-action`,
        headers: { cookie: cookieHeader },
        payload: { kind: 'queue', action: 'queue_clear' },
      });
      expect(clearQueue.statusCode).toBe(200);
      expect(clearQueue.json()).toMatchObject({ ok: true, toastType: 'success' });

      // Invalid payload -> 400; invalid paneKey -> 404
      const badBody = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/card-action`,
        headers: { cookie: cookieHeader },
        payload: { kind: 'goal', action: 'goal_pause', goalId: '' },
      });
      expect(badBody.statusCode).toBe(400);

      const badPane = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encodeURIComponent('local::%1')}/card-action`,
        headers: { cookie: cookieHeader },
        payload: { kind: 'queue', action: 'queue_clear' },
      });
      expect(badPane.statusCode).toBe(404);
    } finally {
      await bundle.cleanupWs();
      await bundle.app.close();
      await monitor.stop();
      appDb.close();
    }
  });
});

interface MockBridgeCall {
  method: string;
  url: string;
  token: string | null;
  body: Record<string, unknown> | null;
}

interface MockBridgeQueuedEntry {
  id: string;
  text: string;
  queued_at: string;
  source: 'feishu' | 'web';
  removable: boolean;
}

function createMockLocalBridgeFetch(opts: {
  expectedToken: string;
  initialRunning?: string[];
  initialSwarm?: string[];
  initialQueues?: Record<string, MockBridgeQueuedEntry[]>;
}): {
  calls: MockBridgeCall[];
  runningChatIds: Set<string>;
  swarmChatIds: Set<string>;
  queues: Map<string, MockBridgeQueuedEntry[]>;
  setFailureMode: (mode: null | 'network' | 'http500' | 'http503' | 'http401') => void;
  fetchImpl: typeof fetch;
} {
  const calls: MockBridgeCall[] = [];
  const runningChatIds = new Set<string>(opts.initialRunning ?? []);
  const swarmChatIds = new Set<string>(opts.initialSwarm ?? []);
  const queues = new Map<string, MockBridgeQueuedEntry[]>();
  for (const [k, v] of Object.entries(opts.initialQueues ?? {})) {
    queues.set(
      k,
      v.map((item) => ({ ...item }))
    );
  }
  let failureMode: null | 'network' | 'http500' | 'http503' | 'http401' = null;
  let itemSeq = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    const token = headers.get('x-feishu-agent-token');
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string' && init.body.trim().startsWith('{')) {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }
    calls.push({ method, url, token, body });

    if (failureMode === 'network') {
      throw new Error('connect ECONNREFUSED 127.0.0.1:8766');
    }
    if (failureMode === 'http500') {
      return new Response(JSON.stringify({ ok: false, error: 'orchestrator loop unavailable' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (failureMode === 'http503') {
      return new Response(JSON.stringify({ ok: false, error: 'bridge starting' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (failureMode === 'http401' || token !== opts.expectedToken) {
      return new Response(JSON.stringify({ ok: false, error: 'Invalid token' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const parsedUrl = new URL(url);

    if (method === 'GET' && parsedUrl.pathname === '/api/local/sessions/state') {
      const queuesObj: Record<string, MockBridgeQueuedEntry[]> = {};
      for (const [chatId, list] of queues.entries()) {
        if (list.length > 0) queuesObj[chatId] = list.map((it) => ({ ...it }));
      }
      return new Response(
        JSON.stringify({
          ok: true,
          running_chat_ids: Array.from(runningChatIds),
          swarm_chat_ids: Array.from(swarmChatIds),
          queues: queuesObj,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (method === 'POST' && parsedUrl.pathname === '/api/local/sessions/send') {
      const chatId = String(body?.chat_id ?? '');
      const text = String(body?.text ?? '');
      const mode = String(body?.mode ?? 'queue');
      if (!chatId || !text.trim()) {
        return new Response(JSON.stringify({ ok: false, error: 'chat_id and text required' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const isBusy = runningChatIds.has(chatId) || swarmChatIds.has(chatId);
      if (isBusy) {
        const list = queues.get(chatId) ?? [];
        itemSeq += 1;
        const itemId = `web_item_${itemSeq}`;
        list.push({
          id: itemId,
          text,
          queued_at: new Date().toISOString(),
          source: 'web',
          removable: true,
        });
        queues.set(chatId, list);
        const steered = mode === 'steer';
        return new Response(
          JSON.stringify({
            ok: true,
            chat_id: chatId,
            delivery: 'feishu_bridge',
            queued: true,
            queue_length: list.length,
            steered,
            item_id: itemId,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      runningChatIds.add(chatId);
      return new Response(
        JSON.stringify({
          ok: true,
          chat_id: chatId,
          delivery: 'feishu_bridge',
          queued: false,
          queue_length: (queues.get(chatId) ?? []).length,
          steered: false,
          item_id: null,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (method === 'POST' && parsedUrl.pathname === '/api/local/sessions/cancel') {
      const chatId = String(body?.chat_id ?? '');
      const wasRunning = runningChatIds.delete(chatId) || swarmChatIds.delete(chatId);
      return new Response(JSON.stringify({ ok: true, cancelled: wasRunning }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (method === 'POST' && parsedUrl.pathname === '/api/local/sessions/queue') {
      const chatId = String(body?.chat_id ?? '');
      const action = String(body?.action ?? '');
      const list = queues.get(chatId) ?? [];
      if (action === 'steer') {
        const steered = list.length > 0;
        if (steered) {
          queues.delete(chatId);
          runningChatIds.add(chatId);
        }
        return new Response(
          JSON.stringify({
            ok: true,
            action: 'steer',
            steered,
            cleared: 0,
            removed: false,
            queue_length: (queues.get(chatId) ?? []).length,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (action === 'clear') {
        const cleared = list.length;
        queues.delete(chatId);
        return new Response(
          JSON.stringify({
            ok: true,
            action: 'clear',
            steered: false,
            cleared,
            removed: false,
            queue_length: 0,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (action === 'remove') {
        const itemId = String(body?.item_id ?? '');
        const idx = list.findIndex((it) => it.id === itemId);
        if (idx < 0) {
          return new Response(JSON.stringify({ ok: false, error: 'Queued message not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        list.splice(idx, 1);
        if (list.length === 0) queues.delete(chatId);
        return new Response(
          JSON.stringify({
            ok: true,
            action: 'remove',
            steered: false,
            cleared: 0,
            removed: true,
            queue_length: list.length,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: false, error: 'invalid action' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: false, error: 'not found' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  return {
    calls,
    runningChatIds,
    swarmChatIds,
    queues,
    setFailureMode: (mode) => {
      failureMode = mode;
    },
    fetchImpl,
  };
}

describe('Feishu local bridge delegation & unified live state', () => {
  it('parses mcp.host, mcp.port, mcp.embed_in_run and computes X-Feishu-Agent-Token accurately', () => {
    const defaultCfg = parseFeishuConfigYaml('feishu:\n  domain: "feishu"\n', '/tmp/f');
    expect(defaultCfg.mcpHost).toBe('127.0.0.1');
    expect(defaultCfg.mcpPort).toBe(8766);
    expect(defaultCfg.mcpEmbedInRun).toBe(true);
    expect(defaultCfg.localBridgeBaseUrl).toBe('http://127.0.0.1:8766');

    const wildcardCfg = parseFeishuConfigYaml(
      `mcp:\n  embed_in_run: true\n  host: "0.0.0.0"\n  port: 9123 # custom port\n`,
      '/tmp/f'
    );
    expect(wildcardCfg.mcpHost).toBe('0.0.0.0');
    expect(wildcardCfg.mcpPort).toBe(9123);
    expect(wildcardCfg.mcpEmbedInRun).toBe(true);
    expect(wildcardCfg.localBridgeBaseUrl).toBe('http://127.0.0.1:9123');

    expect(normalizeLocalBridgeBaseUrl('::', 8766)).toBe('http://127.0.0.1:8766');
    expect(normalizeLocalBridgeBaseUrl('::1', 8766)).toBe('http://[::1]:8766');

    const disabledCfg = parseFeishuConfigYaml(
      `mcp:\n  embed_in_run: false\n  host: "127.0.0.1"\n  port: 8766\n`,
      '/tmp/f'
    );
    expect(disabledCfg.mcpEmbedInRun).toBe(false);
    expect(disabledCfg.localBridgeBaseUrl).toBeNull();

    const secret = 'sec_bridge_token_verify_999';
    const expectedHash = crypto
      .createHash('sha256')
      .update(`feishu-local-bridge:${secret}`, 'utf8')
      .digest('hex');
    expect(computeFeishuLocalBridgeToken(secret)).toBe(expectedHash);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);

    const { feishuDir, agyBaseDir } = createFullFeishuFixture();
    fs.writeFileSync(
      path.join(feishuDir, '.env'),
      `FEISHU_APP_ID=cli_bridge_1\nFEISHU_APP_SECRET=${secret}\n`
    );
    fs.writeFileSync(
      path.join(feishuDir, 'config.yaml'),
      `app:\n  db_path: "./data/feishu_agent.db"\nmcp:\n  embed_in_run: true\n  host: "0.0.0.0"\n  port: 9876\n`
    );

    const enabledMonitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      enableLocalBridge: true,
    });
    const defaultCustomDirMonitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
    });
    try {
      expect(enabledMonitor.isLocalBridgeEnabled()).toBe(true);
      expect(enabledMonitor.getLocalBridgeBaseUrl()).toBe('http://127.0.0.1:9876');
      expect(enabledMonitor.getLocalBridgeToken()).toBe(expectedHash);

      // Existing tests passing custom feishuDir without enableLocalBridge/localBridgeUrl stay on legacy path
      expect(defaultCustomDirMonitor.isLocalBridgeEnabled()).toBe(false);
    } finally {
      enabledMonitor.close();
      defaultCustomDirMonitor.close();
    }

    // embed_in_run: false disables local bridge even when enableLocalBridge is true (without explicit URL)
    fs.writeFileSync(
      path.join(feishuDir, 'config.yaml'),
      `app:\n  db_path: "./data/feishu_agent.db"\nmcp:\n  embed_in_run: false\n  host: "127.0.0.1"\n  port: 8766\n`
    );
    const embedDisabledMonitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      enableLocalBridge: true,
    });
    try {
      expect(embedDisabledMonitor.isLocalBridgeEnabled()).toBe(false);
      expect(embedDisabledMonitor.getLocalBridgeBaseUrl()).toBeNull();
    } finally {
      embedDisabledMonitor.close();
    }
  });

  it('delegates sendFollowUpMessage (queue/steer), cancelWebTurn, steerQueuedMessages, clearQueuedMessages, and removeQueuedMessage to the local bridge', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture();
    const secret = 'sec_delegate_test_abc';
    const expectedToken = computeFeishuLocalBridgeToken(secret);
    fs.writeFileSync(
      path.join(feishuDir, '.env'),
      `FEISHU_APP_ID=cli_delegate\nFEISHU_APP_SECRET=${secret}\n`
    );

    const chatId = 'oc_bridge::thread::om_b1';
    const paneId = makeFeishuPaneId(chatId);
    const nowIso = new Date().toISOString();
    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, topic_title, updated_at)
       VALUES (?, 'notes', '', 'conv-b1', '桥接测试', ?)`
    ).run(chatId, nowIso);
    db.close();

    const bridge = createMockLocalBridgeFetch({ expectedToken });
    const { spawns, spawnImpl } = createMockSpawner(true);
    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      enableLocalBridge: true,
      localBridgeUrl: 'http://127.0.0.1:18766',
      fetchImpl: bridge.fetchImpl,
      spawnImpl,
    });

    try {
      // 1. Send on idle session -> starts immediately via bridge & refreshes state
      const r1 = await monitor.sendFollowUpMessage(paneId, '帮我看下训练日志');
      expect(r1).toMatchObject({
        pid: 0,
        delivery: 'feishu_bridge',
        queued: false,
        queueLength: 0,
        steered: false,
        itemId: null,
      });
      expect(spawns).toHaveLength(0);

      const sendCall1 = bridge.calls.find((c) => c.url.endsWith('/api/local/sessions/send'));
      expect(sendCall1).toMatchObject({
        method: 'POST',
        url: 'http://127.0.0.1:18766/api/local/sessions/send',
        token: expectedToken,
        body: { chat_id: chatId, text: '帮我看下训练日志', mode: 'queue' },
      });

      const snapAfterSend1 = monitor.findSessionByPaneId(paneId)!;
      expect(snapAfterSend1.isRunning).toBe(true);
      expect(snapAfterSend1.meta.isFeishuActiveTurn).toBe(true);
      expect(snapAfterSend1.meta.canCancelTurn).toBe(true);

      // 2. Send while busy (mode=queue) -> queued in bridge & immediately visible in snapshot
      const r2 = await monitor.sendFollowUpMessage(paneId, '补充看下 GPU 温度', { mode: 'queue' });
      expect(r2).toMatchObject({
        delivery: 'feishu_bridge',
        queued: true,
        queueLength: 1,
        steered: false,
        itemId: 'web_item_1',
      });
      const r3 = await monitor.sendFollowUpMessage(paneId, '顺便改一下脚本', { mode: 'steer' });
      expect(r3).toMatchObject({
        delivery: 'feishu_bridge',
        queued: true,
        queueLength: 2,
        steered: true,
        itemId: 'web_item_2',
      });
      expect(monitor.getQueuedMessages(paneId).map((q) => q.id)).toEqual([
        'web_item_1',
        'web_item_2',
      ]);

      // 3. Remove queued item (200) and non-existent item (404 -> clean info response)
      const rmOk = await monitor.removeQueuedMessage(paneId, 'web_item_1');
      expect(rmOk).toMatchObject({ ok: true, toastType: 'success', updatedStatus: 'removed' });
      expect(monitor.getQueuedMessages(paneId).map((q) => q.id)).toEqual(['web_item_2']);

      const rmMissing = await monitor.removeQueuedMessage(paneId, 'non_existent_id');
      expect(rmMissing).toMatchObject({ ok: false, toastType: 'info' });

      // 4. Clear queued messages
      const clearRes = await monitor.clearQueuedMessages(paneId);
      expect(clearRes).toMatchObject({ ok: true, toastType: 'success', updatedStatus: 'cleared' });
      expect(monitor.getQueuedMessages(paneId)).toEqual([]);

      // 5. Enqueue another item & steer immediately via bridge
      await monitor.sendFollowUpMessage(paneId, '立刻切到这个任务');
      expect(monitor.getQueuedMessages(paneId)).toHaveLength(1);
      const steerRes = await monitor.steerQueuedMessages(paneId);
      expect(steerRes).toMatchObject({ ok: true, toastType: 'success', updatedStatus: 'steering' });
      expect(monitor.getQueuedMessages(paneId)).toEqual([]);

      // 6. Cancel running turn via bridge & verify snapshot updates immediately
      const cancelled = await monitor.cancelWebTurn(paneId);
      expect(cancelled).toBe(true);
      const snapAfterCancel = monitor.findSessionByPaneId(paneId)!;
      expect(snapAfterCancel.isRunning).toBe(false);
      expect(snapAfterCancel.meta.isFeishuActiveTurn).toBe(false);
      expect(snapAfterCancel.meta.canCancelTurn).toBe(false);

      // Verify ZERO bare local agy subprocesses were ever spawned
      expect(spawns).toHaveLength(0);
    } finally {
      monitor.close();
    }
  });

  it('merges GET /api/local/sessions/state into FeishuSessionSnapshot (running_chat_ids, swarm_chat_ids, unified queues) and degrades safely offline', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture();
    const secret = 'sec_state_merge_123';
    const expectedToken = computeFeishuLocalBridgeToken(secret);
    fs.writeFileSync(
      path.join(feishuDir, '.env'),
      `FEISHU_APP_ID=cli_state\nFEISHU_APP_SECRET=${secret}\n`
    );

    const chatRunning = 'oc_st::thread::om_run';
    const chatSwarm = 'oc_st::thread::om_swarm';
    const chatIdle = 'oc_st::thread::om_idle';
    const paneRunning = makeFeishuPaneId(chatRunning);
    const paneSwarm = makeFeishuPaneId(chatSwarm);
    const paneIdle = makeFeishuPaneId(chatIdle);
    const nowIso = new Date().toISOString();

    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, topic_title, updated_at)
       VALUES (?, 'notes', '', 'conv-run', '飞书手机发起', ?)`
    ).run(chatRunning, nowIso);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, topic_title, updated_at)
       VALUES (?, 'notes', '', 'conv-swarm', 'Swarm 协作', ?)`
    ).run(chatSwarm, nowIso);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, topic_title, updated_at)
       VALUES (?, 'notes', '', 'conv-idle', '空闲会话', ?)`
    ).run(chatIdle, nowIso);
    db.close();

    const queuedAtFeishu = '2026-12-26T04:55:00Z';
    const queuedAtWeb = '2026-12-26T04:55:10Z';
    const bridge = createMockLocalBridgeFetch({
      expectedToken,
      initialRunning: [chatRunning],
      initialSwarm: [chatSwarm],
      initialQueues: {
        [chatRunning]: [
          {
            id: 'fq_1',
            text: '手机端补充消息',
            queued_at: queuedAtFeishu,
            source: 'feishu',
            removable: false,
          },
          {
            id: 'wq_2',
            text: 'Web 端补充消息',
            queued_at: queuedAtWeb,
            source: 'web',
            removable: true,
          },
        ],
      },
    });

    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      enableLocalBridge: true,
      localBridgeUrl: 'http://127.0.0.1:18766',
      bridgeStateTtlMs: 5000,
      fetchImpl: bridge.fetchImpl,
    });

    try {
      const ok = await monitor.refreshLocalBridgeState(true);
      expect(ok).toBe(true);
      expect(monitor.isLocalBridgeAvailable()).toBe(true);

      // TTL cache hit does NOT trigger a duplicate HTTP GET
      const callsBeforeCachedRefresh = bridge.calls.length;
      await monitor.refreshLocalBridgeState(false);
      expect(bridge.calls.length).toBe(callsBeforeCachedRefresh);

      const list = monitor.listSessions({ includeAll: true });
      const byPane = new Map(list.map((s) => [s.paneId, s]));

      const snapRun = byPane.get(paneRunning)!;
      expect(snapRun.isRunning).toBe(true);
      expect(snapRun.meta.isFeishuActiveTurn).toBe(true);
      expect(snapRun.meta.canCancelTurn).toBe(true);
      expect(snapRun.meta.canSteerQueue).toBe(true);
      expect(snapRun.meta.queuedMessages).toEqual([
        {
          id: 'fq_1',
          text: '手机端补充消息',
          queuedAt: Date.parse(queuedAtFeishu),
          source: 'feishu',
          removable: false,
        },
        {
          id: 'wq_2',
          text: 'Web 端补充消息',
          queuedAt: Date.parse(queuedAtWeb),
          source: 'web',
          removable: true,
        },
      ]);

      // Swarm session (even with zero SQLite active_turns rows) is marked running & cancellable
      const snapSwarm = byPane.get(paneSwarm)!;
      expect(snapSwarm.isRunning).toBe(true);
      expect(snapSwarm.meta.isFeishuActiveTurn).toBe(true);
      expect(snapSwarm.meta.canCancelTurn).toBe(true);
      expect(snapSwarm.meta.canSteerQueue).toBe(false);

      const snapIdle = byPane.get(paneIdle)!;
      expect(snapIdle.isRunning).toBe(false);
      expect(snapIdle.meta.canCancelTurn).toBe(false);
      expect(snapIdle.meta.canSteerQueue).toBe(false);

      // Bridge goes unreachable -> refresh degrades safely without crashing listSessions()
      bridge.setFailureMode('network');
      const okOffline = await monitor.refreshLocalBridgeState(true);
      expect(okOffline).toBe(false);
      expect(monitor.isLocalBridgeAvailable()).toBe(false);

      const offlineSnap = monitor.findSessionByPaneId(paneRunning)!;
      expect(offlineSnap.meta.queuedMessages).toEqual([]);
      expect(offlineSnap.meta.canCancelTurn).toBe(false);
      expect(offlineSnap.meta.canSteerQueue).toBe(false);
    } finally {
      monitor.close();
    }
  });

  it('fails loudly (NEVER falling back to spawnWebTurn) when local bridge is unreachable, returns 5xx/401, or lacks FEISHU_APP_SECRET', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture();
    const secret = 'sec_fail_loud_test';
    const expectedToken = computeFeishuLocalBridgeToken(secret);
    const envPath = path.join(feishuDir, '.env');
    fs.writeFileSync(envPath, `FEISHU_APP_ID=cli_fail\nFEISHU_APP_SECRET=${secret}\n`);

    const chatId = 'oc_fail::thread::om_f1';
    const paneId = makeFeishuPaneId(chatId);
    const nowIso = new Date().toISOString();
    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, updated_at)
       VALUES (?, 'notes', '', 'conv-fail-1', ?)`
    ).run(chatId, nowIso);
    db.close();

    const bridge = createMockLocalBridgeFetch({ expectedToken });
    const { spawns, spawnImpl } = createMockSpawner(true);
    const monitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      enableLocalBridge: true,
      localBridgeUrl: 'http://127.0.0.1:18766',
      fetchImpl: bridge.fetchImpl,
      spawnImpl,
    });

    try {
      // 1. Unreachable / ECONNREFUSED -> 503 + clear Chinese guidance, zero spawns
      bridge.setFailureMode('network');
      await expect(monitor.sendFollowUpMessage(paneId, '测试断连')).rejects.toMatchObject({
        name: 'FeishuLocalBridgeError',
        statusCode: 503,
      });
      await expect(monitor.sendFollowUpMessage(paneId, '测试断连')).rejects.toThrow(
        /feishu-agent\.service/
      );
      await expect(monitor.cancelWebTurn(paneId)).rejects.toMatchObject({
        name: 'FeishuLocalBridgeError',
        statusCode: 503,
      });
      const steerOffline = await monitor.steerQueuedMessages(paneId);
      expect(steerOffline).toMatchObject({ ok: false, toastType: 'error' });
      expect(steerOffline.message).toContain('feishu-agent.service');
      const clearOffline = await monitor.clearQueuedMessages(paneId);
      expect(clearOffline).toMatchObject({ ok: false, toastType: 'error' });
      const removeOffline = await monitor.removeQueuedMessage(paneId, 'item_1');
      expect(removeOffline).toMatchObject({ ok: false, toastType: 'error' });
      expect(spawns).toHaveLength(0);

      // 2. Upstream 500 -> 502 with status & detail, zero spawns
      bridge.setFailureMode('http500');
      await expect(monitor.sendFollowUpMessage(paneId, '测试 500')).rejects.toMatchObject({
        name: 'FeishuLocalBridgeError',
        statusCode: 502,
        upstreamStatus: 500,
      });
      await expect(monitor.sendFollowUpMessage(paneId, '测试 500')).rejects.toThrow(
        /orchestrator loop unavailable/
      );
      expect(spawns).toHaveLength(0);

      // 3. Upstream 401 -> 502 (NEVER 401 so web UI session is not logged out!), zero spawns
      bridge.setFailureMode('http401');
      await expect(monitor.sendFollowUpMessage(paneId, '测试 401')).rejects.toMatchObject({
        name: 'FeishuLocalBridgeError',
        statusCode: 502,
        upstreamStatus: 401,
      });
      await expect(monitor.sendFollowUpMessage(paneId, '测试 401')).rejects.toThrow(
        /FEISHU_APP_SECRET/
      );
      expect(spawns).toHaveLength(0);

      // 4. Missing .env / FEISHU_APP_SECRET -> 503, zero spawns
      bridge.setFailureMode(null);
      fs.unlinkSync(envPath);
      await expect(monitor.sendFollowUpMessage(paneId, '测试缺少密钥')).rejects.toMatchObject({
        name: 'FeishuLocalBridgeError',
        statusCode: 503,
      });
      await expect(monitor.sendFollowUpMessage(paneId, '测试缺少密钥')).rejects.toThrow(
        /FEISHU_APP_SECRET/
      );
      expect(spawns).toHaveLength(0);
    } finally {
      monitor.close();
    }
  });

  it('routes /api/feishu/sessions/:paneKey/send and /api/panes/:paneKey/send through local bridge FIRST (even when a live tmux pane shares conversationId) and surfaces bridge HTTP status codes', async () => {
    const { feishuDir, agyBaseDir, dbPath } = createFullFeishuFixture();
    const appDataDir = makeTempDir('am-bridge-route-data-');
    const secret = 'sec_route_bridge_777';
    const expectedToken = computeFeishuLocalBridgeToken(secret);
    fs.writeFileSync(
      path.join(feishuDir, '.env'),
      `FEISHU_APP_ID=cli_route_bridge\nFEISHU_APP_SECRET=${secret}\n`
    );

    const chatId = 'oc_rt_bridge::thread::om_rb1';
    const paneId = makeFeishuPaneId(chatId);
    const paneKey = `local::${paneId}`;
    const sharedConvId = '55555555-6666-7777-8888-999999999999';
    const nowIso = new Date().toISOString();

    const db = new Database(dbPath);
    db.prepare(
      `INSERT INTO chat_sessions (chat_id, workspace_name, doc_alias, agy_conversation_id, topic_title, updated_at)
       VALUES (?, 'notes', '', ?, '桥接路由集成', ?)`
    ).run(chatId, sharedConvId, nowIso);
    db.close();

    // Seed a fake live tmux pane sharing the exact same conversationId to confirm Feishu bridge takes strict priority
    const tmuxSendCalls: Array<{ paneId: string; text: string }> = [];
    const liveTmuxPane: RawTmuxPane = {
      sessionId: '$1',
      sessionName: 'feishu',
      sessionAttached: true,
      windowId: '@1',
      windowIndex: 1,
      windowName: 'takeover',
      windowActive: true,
      paneId: '%99',
      paneIndex: 1,
      width: 120,
      height: 40,
      active: true,
      dead: false,
      currentCommand: 'agy',
      paneTitle: 'agy',
      currentPath: feishuDir,
      pid: 99999,
    };
    const localDriver: HostDriver = {
      ...createFakeHostDriver(),
      listPanes: async () => [liveTmuxPane],
      sendText: async (targetPaneId, text) => {
        tmuxSendCalls.push({ paneId: targetPaneId, text });
      },
    };

    const bridge = createMockLocalBridgeFetch({ expectedToken });
    const { spawns, spawnImpl } = createMockSpawner(true);
    const feishuMonitor = new FeishuAgentMonitor({
      feishuDir,
      agyBaseDir,
      enableFeishuApiLookup: false,
      enableLocalBridge: true,
      localBridgeUrl: 'http://127.0.0.1:18766',
      fetchImpl: bridge.fetchImpl,
      spawnImpl,
    });
    const appDb = new AppDatabase({
      dataDir: appDataDir,
      defaultPollIntervalMs: 1500,
      defaultSilenceThresholdMs: 4500,
    });
    const auth = new AuthService({ dataDir: appDataDir, envPassword: 'secret' });
    const monitor = new MonitorEngine({
      db: appDb,
      dataDir: appDataDir,
      localDriver,
      agyEnricher: new AgyEnricher(agyBaseDir),
      feishuMonitor,
    });
    await monitor.pollHost('local');

    // Attach sharedConvId onto cached local tmux pane to simulate active tmux takeover
    const cachedTmuxPane = monitor.getPane('local::%99');
    if (cachedTmuxPane) {
      cachedTmuxPane.conversationId = sharedConvId;
    }

    const bundle = await createServer({
      config: {
        host: '127.0.0.1',
        port: 0,
        dataDir: appDataDir,
        trustProxy: false,
        envPassword: 'secret',
        envSessionSecret: '',
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(appDataDir, 'nonexistent-web-dist'),
      },
      auth,
      monitor,
    });

    try {
      const cookieHeader = `${SESSION_COOKIE_NAME}=${auth.createSessionToken()}`;
      const encKey = encodeURIComponent(paneKey);

      // 1. /api/feishu/sessions/:paneKey/send -> routes via feishu_bridge (NOT tmux, NOT headless spawn!)
      const send1 = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/send`,
        headers: { cookie: cookieHeader },
        payload: { text: '同步到飞书客户端' },
      });
      expect(send1.statusCode).toBe(200);
      expect(send1.json()).toMatchObject({
        ok: true,
        delivery: 'feishu_bridge',
        paneKey,
        queued: false,
        queueLength: 0,
        steered: false,
      });
      expect(tmuxSendCalls).toEqual([]);
      expect(spawns).toHaveLength(0);

      // 2. /api/panes/:paneKey/send for Feishu pane -> also routes through feishu_bridge (queues while busy)
      const sendViaPane = await bundle.app.inject({
        method: 'POST',
        url: `/api/panes/${encKey}/send`,
        headers: { cookie: cookieHeader },
        payload: { text: '通过通用 pane send 排队' },
      });
      expect(sendViaPane.statusCode).toBe(200);
      expect(tmuxSendCalls).toEqual([]);

      // 3. /transcript immediately reflects bridge running + queued state
      const tr = await bundle.app.inject({
        method: 'GET',
        url: `/api/feishu/sessions/${encKey}/transcript`,
        headers: { cookie: cookieHeader },
      });
      expect(tr.statusCode).toBe(200);
      const trJson = tr.json();
      expect(trJson.feishuMeta.canCancelTurn).toBe(true);
      expect(trJson.feishuMeta.canSteerQueue).toBe(true);
      expect(trJson.feishuMeta.queuedMessages).toHaveLength(1);
      expect(trJson.feishuMeta.queuedMessages[0].text).toBe('通过通用 pane send 排队');

      // 4. /card-action queue_clear delegates to bridge
      const clearRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/card-action`,
        headers: { cookie: cookieHeader },
        payload: { kind: 'queue', action: 'queue_clear' },
      });
      expect(clearRes.statusCode).toBe(200);
      expect(clearRes.json()).toMatchObject({ ok: true, toastType: 'success', updatedStatus: 'cleared' });

      // 5. /cancel awaits bridge cancel cleanly
      const cancelRes = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/cancel`,
        headers: { cookie: cookieHeader },
      });
      expect(cancelRes.statusCode).toBe(200);
      expect(cancelRes.json()).toEqual({ ok: true, cancelled: true });

      // 6. Bridge unreachable -> /send, /panes/:key/send, /cancel return 503 with clear error; zero tmux/spawn fallback!
      bridge.setFailureMode('network');
      const sendDown = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/send`,
        headers: { cookie: cookieHeader },
        payload: { text: '断连测试' },
      });
      expect(sendDown.statusCode).toBe(503);
      expect(sendDown.json().error).toContain('feishu-agent.service');

      const paneSendDown = await bundle.app.inject({
        method: 'POST',
        url: `/api/panes/${encKey}/send`,
        headers: { cookie: cookieHeader },
        payload: { text: '断连测试 2' },
      });
      expect(paneSendDown.statusCode).toBe(503);

      const cancelDown = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/cancel`,
        headers: { cookie: cookieHeader },
      });
      expect(cancelDown.statusCode).toBe(503);

      // 7. Bridge 401 -> returns 502 (NEVER 401) to protect Agent Monitor web auth session
      bridge.setFailureMode('http401');
      const sendAuthErr = await bundle.app.inject({
        method: 'POST',
        url: `/api/feishu/sessions/${encKey}/send`,
        headers: { cookie: cookieHeader },
        payload: { text: '鉴权失败测试' },
      });
      expect(sendAuthErr.statusCode).toBe(502);
      expect(sendAuthErr.json().error).toContain('FEISHU_APP_SECRET');

      expect(tmuxSendCalls).toEqual([]);
      expect(spawns).toHaveLength(0);
      expect(FeishuLocalBridgeError).toBeDefined();
    } finally {
      await bundle.cleanupWs();
      await bundle.app.close();
      await monitor.stop();
      appDb.close();
    }
  });
});
