import { describe, expect, it } from 'vitest';
import {
  buildRemoteStandaloneTranscriptResponse,
  classifyRemoteHostTerminal,
  parseRemoteStandaloneScanOutput,
  type RemoteStandaloneScanPayload,
} from '../src/enrichment/remote-standalone.js';

describe('Remote non-tmux standalone agent discovery & transcript parsing', () => {
  it('classifies remote hosting environments accurately (SSH bash/zsh, VS Code Remote SSH, GNU Screen, Jupyter)', () => {
    expect(
      classifyRemoteHostTerminal(
        [
          { pid: 1001, comm: 'zsh', args: ['-zsh'] },
          { pid: 900, comm: 'sshd', args: ['sshd: yy@pts/3'] },
        ],
        { SSH_TTY: '/dev/pts/3' }
      )
    ).toEqual({ terminalApp: 'ssh-shell', terminalLabel: 'SSH (zsh)' });

    expect(
      classifyRemoteHostTerminal(
        [
          { pid: 2001, comm: 'bash', args: ['/bin/bash'] },
          { pid: 1990, comm: 'sshd', args: ['sshd: root@pts/1'] },
        ],
        { SSH_CONNECTION: '10.0.0.2 51234 10.0.0.1 22' }
      )
    ).toEqual({ terminalApp: 'ssh-shell', terminalLabel: 'SSH (bash)' });

    expect(
      classifyRemoteHostTerminal(
        [
          { pid: 3001, comm: 'bash', args: ['/bin/bash'] },
          {
            pid: 2990,
            comm: 'node',
            args: ['/home/yy/.vscode-server/cli/servers/Stable/server/node', 'ptyHost'],
          },
        ],
        {}
      )
    ).toEqual({ terminalApp: 'vscode-remote', terminalLabel: 'VS Code SSH' });

    expect(
      classifyRemoteHostTerminal(
        [
          { pid: 4001, comm: 'bash', args: ['bash'] },
          { pid: 4000, comm: 'screen', args: ['SCREEN', '-S', 'train'] },
        ],
        { STY: '4000.train' }
      )
    ).toEqual({ terminalApp: 'screen', terminalLabel: 'GNU Screen' });
  });

  it('discovers bare SSH bash/zsh agy/claude/codex processes, excludes tmux/claimed/non-interactive daemons, and deduplicates wrappers', () => {
    const now = 1_798_000_000_000;
    const convAgy = '11111111-2222-3333-4444-555555555555';
    const convClaimed = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    const payload: RemoteStandaloneScanPayload = {
      candidates: [
        // 1. Standalone remote agy running in bare SSH zsh (MUST KEEP)
        {
          pid: 5100,
          ppid: 5000,
          comm: 'agy',
          tty: 'pts/4',
          ttyNr: 0,
          cwd: '/data/yy/robot_rl',
          args: ['agy'],
          ancestors: [
            { pid: 5000, comm: 'zsh', args: ['-zsh'] },
            { pid: 4990, comm: 'sshd', args: ['sshd: yy@pts/4'] },
          ],
          env: { SSH_TTY: '/dev/pts/4' },
          startedAt: now - 120_000,
          presenceConvId: convAgy,
          agy: {
            conversationId: convAgy,
            title: 'Remote Bare Zsh Training Debug',
            status: 'CASCADE_RUN_STATUS_IDLE',
            notFullyIdle: false,
            stepCount: 18,
            lastModified: new Date(now - 5_000).toISOString(),
            hasReplyForLatestPrompt: true,
            hasCleanFinalReply: true,
            latestPrompt: '检查 GPU 0 显存是否正常',
            latestReply: {
              text: 'GPU 0 显存占用 12.4 GiB，训练步速稳定。',
              createdAt: new Date(now - 5_000).toISOString(),
            },
            transcriptPath: `/home/yy/.gemini/antigravity-cli/brain/${convAgy}/.system_generated/logs/transcript_full.jsonl`,
          },
        },
        // 2. Wrapper -> leaf child claude pair on same TTY in VS Code Remote SSH (MUST keep leaf 6102 only)
        {
          pid: 6101,
          ppid: 6000,
          comm: 'claude',
          tty: 'pts/6',
          ttyNr: 0,
          cwd: '/data/yy/backend',
          args: ['/usr/bin/env', 'claude'],
          ancestors: [
            { pid: 6000, comm: 'bash', args: ['/bin/bash'] },
            { pid: 5990, comm: 'node', args: ['/home/yy/.vscode-server/bin/abc/node', 'ptyHost'] },
          ],
          env: { VSCODE_IPC_HOOK_CLI: '/tmp/vscode-ipc.sock' },
          startedAt: now - 90_000,
          presenceConvId: null,
          claude: null,
        },
        {
          pid: 6102,
          ppid: 6101,
          comm: 'node',
          tty: 'pts/6',
          ttyNr: 0,
          cwd: '/data/yy/backend',
          args: ['node', '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js'],
          ancestors: [
            { pid: 6101, comm: 'claude', args: ['/usr/bin/env', 'claude'] },
            { pid: 6000, comm: 'bash', args: ['/bin/bash'] },
            { pid: 5990, comm: 'node', args: ['/home/yy/.vscode-server/bin/abc/node', 'ptyHost'] },
          ],
          env: { VSCODE_IPC_HOOK_CLI: '/tmp/vscode-ipc.sock' },
          startedAt: now - 89_500,
          presenceConvId: null,
          claude: {
            sessionId: 'claude-sess-remote-1',
            title: 'Fix CUDA OOM',
            model: 'claude-sonnet-4-6',
            isRunning: true,
            latestPrompt: '修复 batch size 溢出问题',
            latestReply: null,
            hasReplyForLatestPrompt: false,
            latestTool: { name: 'Edit', args: { file_path: '/data/yy/backend/train.py' } },
            lastModifiedMs: now - 1_500,
            turnCount: 3,
            transcriptPath: '/home/yy/.claude/projects/-data-yy-backend/claude-sess-remote-1.jsonl',
          },
        },
        // 3. Process inside tmux ancestor (MUST SKIP)
        {
          pid: 7100,
          ppid: 7000,
          comm: 'codex',
          tty: 'pts/9',
          ttyNr: 0,
          cwd: '/data/yy/proj',
          args: ['codex'],
          ancestors: [
            { pid: 7000, comm: 'zsh', args: ['-zsh'] },
            { pid: 6999, comm: 'tmux: server', args: ['tmux', 'new-session'] },
          ],
          env: {},
          startedAt: now - 60_000,
          presenceConvId: null,
        },
        // 4. Process with TMUX env set (MUST SKIP)
        {
          pid: 7200,
          ppid: 7190,
          comm: 'agy',
          tty: 'pts/10',
          ttyNr: 0,
          cwd: '/data/yy/proj',
          args: ['agy'],
          ancestors: [{ pid: 7190, comm: 'bash', args: ['bash'] }],
          env: { TMUX: '/tmp/tmux-1000/default,123,0' },
          startedAt: now - 60_000,
          presenceConvId: null,
        },
        // 5. Process whose conversationId is already claimed by a remote tmux pane (MUST SKIP)
        {
          pid: 7300,
          ppid: 7290,
          comm: 'agy',
          tty: 'pts/11',
          ttyNr: 0,
          cwd: '/data/yy/proj',
          args: ['agy', `--conversation=${convClaimed}`],
          ancestors: [{ pid: 7290, comm: 'zsh', args: ['-zsh'] }],
          env: { SSH_TTY: '/dev/pts/11' },
          startedAt: now - 60_000,
          presenceConvId: convClaimed,
          agy: { conversationId: convClaimed, status: 'CASCADE_RUN_STATUS_IDLE' },
        },
        // 6. Non-interactive MCP helper process (MUST SKIP via detectStandaloneAgentFromArgs)
        {
          pid: 7400,
          ppid: 7390,
          comm: 'node',
          tty: null,
          ttyNr: 0,
          cwd: '/data/yy/proj',
          args: ['claude', 'mcp', 'serve'],
          ancestors: [{ pid: 7390, comm: 'bash', args: ['bash'] }],
          env: {},
          startedAt: now - 60_000,
          presenceConvId: null,
        },
      ],
    };

    const { sessions, cachedByPid } = parseRemoteStandaloneScanOutput(payload, {
      tmuxPids: new Set([7000]),
      claimedConversationIds: new Set([convClaimed]),
      now,
    });

    expect(sessions.map((s) => [s.paneId, s.agentKind, s.meta.terminalLabel])).toEqual([
      ['standalone:5100', 'agy', 'SSH (zsh)'],
      ['standalone:6102', 'claude', 'VS Code SSH'],
    ]);

    const agySess = sessions[0];
    expect(agySess.sessionTitle).toBe('Remote Bare Zsh Training Debug');
    expect(agySess.isRunning).toBe(false);
    expect(agySess.isMonitoring).toBe(false);
    expect(agySess.hasReplyForLatestPrompt).toBe(true);
    expect(agySess.latestReply?.preview).toContain('GPU 0 显存占用 12.4 GiB');
    expect(cachedByPid.get(5100)?.transcriptPath).toContain(convAgy);

    const claudeSess = sessions[1];
    expect(claudeSess.sessionTitle).toBe('Fix CUDA OOM');
    expect(claudeSess.isRunning).toBe(true);
    expect(claudeSess.hasReplyForLatestPrompt).toBe(false);
    expect(claudeSess.currentProgress).toBe('正在修改 train.py');
    expect(claudeSess.meta.canSendInput).toBe(false);
  });

  it('builds structured StandaloneTranscriptResponse from remote Agy and Claude JSONL tails', () => {
    const now = 1_798_000_000_000;
    const agyJsonl = [
      JSON.stringify({
        step_index: 1,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: new Date(now - 20_000).toISOString(),
        content: '<USER_REQUEST>\n帮我看下 4090 上训练日志\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        created_at: new Date(now - 10_000).toISOString(),
        content: '已完成检查：当前 loss 稳定下降，无 NaN。',
      }),
    ].join('\n');

    const agyResp = buildRemoteStandaloneTranscriptResponse({
      paneKey: '4090-b9e571::standalone:5100',
      paneId: 'standalone:5100',
      payload: {
        found: true,
        source: 'agy',
        mtimeMs: now - 10_000,
        isRunning: false,
        title: 'Remote Training Log Check',
        conversationId: '11111111-2222-3333-4444-555555555555',
        text: agyJsonl,
      },
      now,
    });

    expect(agyResp.paneKey).toBe('4090-b9e571::standalone:5100');
    expect(agyResp.transcriptSource).toBe('agy');
    expect(agyResp.totalTurns).toBe(1);
    expect(agyResp.turns[0].userPrompt).toBe('帮我看下 4090 上训练日志');
    expect(agyResp.turns[0].assistantReply).toContain('当前 loss 稳定下降');

    const claudeJsonl = [
      JSON.stringify({
        type: 'user',
        sessionId: 'claude-remote-99',
        timestamp: new Date(now - 30_000).toISOString(),
        message: { role: 'user', content: 'Optimize dataloader workers' },
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(now - 15_000).toISOString(),
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Increased num_workers to 8 and enabled pin_memory.' }],
        },
      }),
    ].join('\n');

    const claudeResp = buildRemoteStandaloneTranscriptResponse({
      paneKey: 'hongjun-2546c5::standalone:6102',
      paneId: 'standalone:6102',
      payload: {
        found: true,
        source: 'claude',
        mtimeMs: now - 15_000,
        text: claudeJsonl,
      },
      now,
    });

    expect(claudeResp.transcriptSource).toBe('claude');
    expect(claudeResp.conversationId).toBe('claude-remote-99');
    expect(claudeResp.model).toBe('claude-sonnet-4-6');
    expect(claudeResp.totalTurns).toBe(1);
    expect(claudeResp.turns[0].userPrompt).toBe('Optimize dataloader workers');
    expect(claudeResp.turns[0].assistantReply).toContain('num_workers to 8');
  });
});
