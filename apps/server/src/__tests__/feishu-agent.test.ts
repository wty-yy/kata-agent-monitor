import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { AgyEnricher } from '../enrichment/agy-enricher.js';
import {
  FeishuAgentMonitor,
  computeFeishuSessionSortTimestamp,
  extractFeishuMessageTitle,
  makeFeishuPaneId,
  normalizeFeishuTopicTitle,
  parseAgyTranscriptTurns,
  parseFeishuConfigYaml,
  resolveFeishuDisplayTitle,
  stripFeishuSenderPrefix,
} from '../enrichment/feishu-agent.js';
import { evaluatePaneTransition } from '../engine/state-machine.js';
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
