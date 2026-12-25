import { describe, expect, it } from 'vitest';
import {
  buildCompactPreview,
  cleanTerminalLines,
  detectNeedsAttention,
  extractRealUserPrompt,
  extractTerminalGoalProgress,
  extractTerminalLiveFooterActivity,
  extractTerminalPromptAndProgress,
  extractTerminalReply,
  formatToolCallProgress,
  isTerminalSwarmBannerDone,
  isTerminalTranscriptBrowsing,
  stripAnsi,
} from '../enrichment/terminal-cleaner.js';

describe('Terminal ANSI cleaner & Approval detector', () => {
  it('strips ANSI CSI/SGR/OSC sequences and resolves carriage returns', () => {
    const raw =
      '\x1b]0;agy --conversation=abc\x07\x1b[38;2;56;189;248mHello\x1b[0m \x1b[1;32mWorld\x1b[0m\r\nLoading 10%\rDone 100%\n';
    expect(stripAnsi(raw)).toBe('Hello World\nDone 100%\n');
  });

  it('removes box-drawing chrome, spinners, and footer hints to extract clean terminal reply', () => {
    const previous = [
      '┌────────────────────────────────┐',
      '│ Previous turn finished.        │',
      '└────────────────────────────────┘',
      '❯ ',
    ].join('\n');

    const current = [
      '┌────────────────────────────────┐',
      '│ Previous turn finished.        │',
      '└────────────────────────────────┘',
      '⠋',
      '│ Refactored auth middleware cleanly.',
      '│ Added 12 unit tests in auth.test.ts.',
      '│ All checks are green.',
      '──────────────────────────────────',
      '❯ ',
      'Esc to interrupt  ? for shortcuts',
      '12.4k tokens  context left: 82%',
    ].join('\n');

    const cleaned = cleanTerminalLines(current);
    expect(cleaned).not.toContain('⠋');
    expect(cleaned.some((l) => l.includes('Esc to interrupt'))).toBe(false);
    expect(cleaned.some((l) => l.includes('context left'))).toBe(false);

    const summary = extractTerminalReply(current, previous, 123456);
    expect(summary).not.toBeNull();
    expect(summary!.format).toBe('terminal');
    expect(summary!.capturedAt).toBe(123456);
    expect(summary!.fullText).toContain('Refactored auth middleware cleanly.');
    expect(summary!.fullText).not.toContain('Previous turn finished.');
    expect(summary!.preview.split('\n').length).toBeLessThanOrEqual(3);
  });

  it('detects interactive approval and confirmation prompts accurately', () => {
    expect(
      detectNeedsAttention('Running command: rm -rf dist\nDo you want to proceed?\n1. Yes\n2. No')
    ).toMatchObject({ waiting: true });

    expect(
      detectNeedsAttention('Apply patch to src/index.ts? [Y/n]')
    ).toMatchObject({ waiting: true });

    expect(
      detectNeedsAttention('Tool permission requested\nAllow once   Allow always   Deny')
    ).toMatchObject({ waiting: true });

    expect(
      detectNeedsAttention('Select an option:\n  Enter to confirm · Esc to cancel')
    ).toMatchObject({ waiting: true });

    expect(
      detectNeedsAttention('Waiting for approval before executing bash command')
    ).toMatchObject({ waiting: true });
  });

  it('does not false-positive on streaming footers or ordinary shell output', () => {
    expect(
      detectNeedsAttention('Compiling TypeScript...\nThinking... (Esc to interrupt)\n')
    ).toEqual({ waiting: false, hint: null });

    expect(
      detectNeedsAttention('Generating... / esc to cancel\n')
    ).toEqual({ waiting: false, hint: null });

    expect(
      detectNeedsAttention('dev@workstation:~/repo$ git status\nnothing to commit, working tree clean\n❯ ')
    ).toEqual({ waiting: false, hint: null });
  });

  it('strips raw Markdown link URLs and formatting markers in buildCompactPreview', () => {
    const md = [
      '## Updated [server.ts](file:///home/dev/repo/apps/server/src/server.ts#L10-L20)',
      '- See **[API Docs](https://example.com/docs/v1(beta))** and `auth.ts`',
      '> *Note*: fixed ~~old~~ bug',
    ].join('\n');

    const preview = buildCompactPreview(md, 3, 240);
    expect(preview).toBe(
      [
        'Updated server.ts',
        '• See API Docs and auth.ts',
        'Note: fixed old bug',
      ].join('\n')
    );
    expect(preview).not.toContain('file://');
    expect(preview).not.toContain('https://');
  });

  it('does not treat a completed [done] Swarm terminal banner as active monitoring', () => {
    const doneBanner = [
      '────────────────────────────────────',
      '>',
      '────────────────────────────────────',
      '  ● Swarm(Build feishu-agent)  bridge-cli: @coordinator [done] Fixed all 8 items · 16 posts · alt+s board · alt+x dismiss',
      '-- INSERT -- ? for shortcuts',
    ].join('\n');

    const progress = extractTerminalGoalProgress(doneBanner, 1000);
    expect(progress).toBeNull();
  });

  it('extracts clean user prompts from <USER_REQUEST> and rejects system-only wrappers', () => {
    expect(
      extractRealUserPrompt(
        '<USER_REQUEST>\n  第一行问题\n  第二行补充细节  \n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-18\n</ADDITIONAL_METADATA>'
      )
    ).toBe('第一行问题 第二行补充细节');

    expect(
      extractRealUserPrompt('<SYSTEM_MESSAGE>\n[board] latest message is #40\n</SYSTEM_MESSAGE>')
    ).toBeNull();

    expect(
      extractRealUserPrompt('<CONTEXT_SUMMARY>\nPrevious conversation summary...\n</CONTEXT_SUMMARY>')
    ).toBeNull();

    expect(
      extractRealUserPrompt(
        '<SYSTEM_MESSAGE>Notice</SYSTEM_MESSAGE>\n<USER_REQUEST>真正的问题</USER_REQUEST>'
      )
    ).toBe('真正的问题');
  });

  it('formats native tool calls into concise Chinese live progress strings', () => {
    expect(
      formatToolCallProgress('run_command', {
        toolSummary: '"Unit test execution"',
        CommandLine: '"pnpm test"',
      })
    ).toBe('正在执行：Unit test execution');

    expect(
      formatToolCallProgress('edit_file', { Path: '"/home/dev/repo/apps/server/src/engine/monitor.ts"' })
    ).toBe('正在修改 monitor.ts');

    expect(
      formatToolCallProgress('read_file', { Path: '"/home/dev/repo/packages/shared/src/types.ts"' })
    ).toBe('正在查看 types.ts');

    expect(formatToolCallProgress('swarm', { action: 'add', name: 'qa-verifier' })).toBe(
      'Swarm 调度：qa-verifier'
    );
    expect(formatToolCallProgress('swarm_wait', { since: 40 })).toBe('等待 Swarm 成员回报中...');
    expect(formatToolCallProgress('invoke_subagent', { Role: 'Code Reviewer' })).toBe(
      '子代理运行中：Code Reviewer'
    );
    expect(formatToolCallProgress('ask_question', { question: '是否立即部署？' })).toBe(
      '等待确认：是否立即部署？'
    );
    expect(formatToolCallProgress('grep_search', { Query: 'matchesPaneSearch' })).toBe(
      '正在检索：matchesPaneSearch'
    );
    expect(formatToolCallProgress('custom_linter', {})).toBe('正在调用 custom_linter');
  });

  it('extracts latest terminal prompt line and live progress lines below it', () => {
    const capture = [
      '❯ 之前的旧问题',
      '旧回答已经结束。',
      '────────────────────────────────────',
      '❯ 请帮我检查 auth.test.ts 并修复超时问题',
      '• Explored apps/server/src/auth.ts',
      '• Ran pnpm --filter @agent-monitor/server test',
      '⠙ Running tests... (4s · esc to interrupt)',
      '❯ ',
      'Esc to interrupt  ? for shortcuts',
      '14.2k tokens  context left: 79%',
    ].join('\n');

    const extracted = extractTerminalPromptAndProgress(capture);
    expect(extracted.latestPrompt).toBe('请帮我检查 auth.test.ts 并修复超时问题');
    expect(extracted.currentProgress).toBe(
      '• Ran pnpm --filter @agent-monitor/server test\nRunning tests... (4s)'
    );
  });

  it('strips Codex footer chrome and detects Browsing transcript mode cleanly', () => {
    const codexCapture = [
      '› 检查 Docker 加载状态',
      '已经确认容器镜像加载完成，当前无报错。',
      'Worked for 3m 18s • Oct 22 at 02:45',
      '› Ask Codex to do anything',
      '  gpt-6.1-sol high · ~/Downloads · 检查 Docker 加载状态',
      '  ← for agents · ? for shortcuts',
      '  Browsing transcript · ↑↓/jk scroll · ←→/hl prompts · ctrl+t details · ↵ rewind · esc back',
    ].join('\n');

    expect(isTerminalTranscriptBrowsing(codexCapture)).toBe(true);
    const reply = extractTerminalReply(codexCapture, null, 1000);
    expect(reply).not.toBeNull();
    expect(reply!.preview).toContain('已经确认容器镜像加载完成');
    expect(reply!.preview).not.toContain('Ask Codex');
    expect(reply!.preview).not.toContain('gpt-6.1-sol');
    expect(reply!.preview).not.toContain('Browsing transcript');
  });

  it('detects live timer/cron running below Swarm(...) Done and active Swarm subagents without matching prose or idle Swarm banners', () => {
    // 1. go2 skill moe: Swarm(...) Done above `[15:06:54] 3h timer running` + `1 task(s) · /tasks`
    const go2TimerCapture = [
      '  (注：GPU 2 上的 v0.3.post18 五专家 Track B 仍在正常推进)',
      '────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Implement, verify & launch v0.3.post13 climb …)  Done · 60 posts · alt+s board · alt+x dismiss',
      '  ● [15:06:54] 3h timer running',
      '────────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · high · 1 task(s) · /tasks',
    ].join('\n');

    const go2Footer = extractTerminalLiveFooterActivity(go2TimerCapture, 1000);
    expect(go2Footer).not.toBeNull();
    expect(go2Footer!.active).toBe(true);
    expect(go2Footer!.mode).toBe('schedule');
    expect(go2Footer!.scheduleInfo?.kind).toBe('timer');
    expect(go2Footer!.scheduleInfo?.intervalText).toContain('3h');
    expect(go2Footer!.swarmInfo).toBeNull();

    // 2. g1 getup smp e2e: Swarm(...) Done above `[16:02:19] cron (every 2 hours) running`
    const g1CronCapture = [
      '  v0.2.5.post28 巡检正常。继续后台看护。',
      '────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Implement v0.2.5.post27 5-skill getup fix, com…)  Done · 144 posts · alt+s board · alt+x dismiss',
      '  ● [16:02:19] cron (every 2 hours) running',
      '────────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · xhigh · 1 task(s) · /tasks',
    ].join('\n');

    const g1Footer = extractTerminalLiveFooterActivity(g1CronCapture, 2000);
    expect(g1Footer).not.toBeNull();
    expect(g1Footer!.active).toBe(true);
    expect(g1Footer!.mode).toBe('schedule');
    expect(g1Footer!.scheduleInfo?.kind).toBe('cron');
    expect(g1Footer!.scheduleInfo?.intervalText).toContain('every 2 hours');
    expect(g1Footer!.swarmInfo).toBeNull();

    // 3. host:7.2 active Swarm with Agent(worker: ...) rows and `3 subagents · /agents`
    const activeSwarmCapture = [
      '  已经派发 3 位 Swarm 成员并行修复。',
      '────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Fix Alt-Screen Overlay Lines & Sticky Prompt Sync)  coordinator: @monitoring-state-fixer … · 163 posts · alt+s board · alt+x dismiss',
      '  ● Agent(worker: Swarm Worker (monitoring-state-fixer))  List server source files · 12s',
      '  ● Agent(worker: Swarm Worker (wheel-sync-auditor))  Running command · 9m42s',
      '  ● Agent(worker: Swarm Worker (stitcher-overlay-fixer))  Editing files · 9m42s',
      '────────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · xhigh · 3 subagents · /agents',
    ].join('\n');

    const swarmFooter = extractTerminalLiveFooterActivity(activeSwarmCapture, 3000);
    expect(swarmFooter).not.toBeNull();
    expect(swarmFooter!.active).toBe(true);
    expect(swarmFooter!.mode).toBe('swarm');
    expect(swarmFooter!.swarmInfo).toMatchObject({
      title: 'Fix Alt-Screen Overlay Lines & Sticky Prompt Sync',
      activeWorkers: 3,
      postCount: 163,
    });

    // 4. Negative: prose ABOVE `>` quoting `● [15:06:54] 3h timer running` + idle Swarm banner WITHOUT `Done ·`
    const idleWithQuotedTimerProse = [
      '  • 图 1 (go2 skill moe)：终端底部明显还有 ● [15:06:54] 3h timer running（以及 1 task(s) · /tasks）',
      '────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Build feishu-agent (Feishu Bridge +…)  bridge-cli: @co… · 16 posts · alt+s board · alt+x dismiss',
      '────────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                                 Gemini Neon · xhigh',
    ].join('\n');

    expect(extractTerminalLiveFooterActivity(idleWithQuotedTimerProse, 4000)).toBeNull();

    // 5. Concluded Swarm (`Done ·`) where unkilled `Swarm Worker (monitor)` wakes up briefly:
    //    must NOT trigger live footer monitoring (exact local::%61 JQ regression).
    const monitorWakeupAfterDone = [
      '  三、动笔前需你拍板 3 个小问题（确认后立即全套生成 V3）',
      '────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(V3 B.x Streamline & Diagram Plan)  Done · 48 posts · alt+s board · alt+x dismiss',
      '  ● Agent(worker: Swarm Worker (monitor))  Checking board · 5s',
      '────────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · xhigh · 1 subagents · /agents',
    ].join('\n');

    expect(isTerminalSwarmBannerDone(monitorWakeupAfterDone)).toBe(true);
    expect(extractTerminalLiveFooterActivity(monitorWakeupAfterDone, 5000)).toBeNull();

    // 6. Compact terminal hiding `● Agent(...)` row with `Swarm(...) Done` + `1 subagent · /agents`
    const compactMonitorWakeup = [
      '  全部代码切换、验证、commit 与 push 已完成。',
      '────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Go2 collision URDF/USD upgrade and verification)  Done · 19 posts · alt+s board · alt+x dismiss',
      '────────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · xhigh · 1 subagent · /agents',
    ].join('\n');
    expect(isTerminalSwarmBannerDone(compactMonitorWakeup)).toBe(true);
    expect(extractTerminalLiveFooterActivity(compactMonitorWakeup, 6000)).toBeNull();

    // 7. Active Swarm with 2 real workers + 1 monitor worker -> reports only the 2 real workers
    const mixedWithMonitor = [
      '  已派出 2 位 worker 并行工作。',
      '────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Active Task)  coordinator: @worker-a … · 12 posts · alt+s board · alt+x dismiss',
      '  ● Agent(worker: Swarm Worker (worker-a))  Editing files · 1m',
      '  ● Agent(worker: Swarm Worker (worker-b))  Running tests · 45s',
      '  ● Agent(worker: Swarm Worker (monitor))  Watching board · 5s',
      '────────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · xhigh · 3 subagents · /agents',
    ].join('\n');
    expect(isTerminalSwarmBannerDone(mixedWithMonitor)).toBe(false);
    const mixedFooter = extractTerminalLiveFooterActivity(mixedWithMonitor, 7000);
    expect(mixedFooter).not.toBeNull();
    expect(mixedFooter!.mode).toBe('swarm');
    expect(mixedFooter!.swarmInfo?.activeWorkers).toBe(2);

    // 8. Real non-monitor subagent below `Swarm(...) Done` is STILL detected as active
    const realSubagentAfterDone = [
      '  启动独立探索子代理。',
      '────────────────────────────────────────────────────────────────────────────',
      '>',
      '────────────────────────────────────────────────────────────────────────────',
      '  ● Swarm(Previous Swarm)  Done · 19 posts · alt+s board · alt+x dismiss',
      '  ● Agent(explore: Search codebase)  Reading files · 8s',
      '────────────────────────────────────────────────────────────────────────────',
      '-- INSERT -- ? for shortcuts                 Gemini Neon · xhigh · 1 subagent · /agents',
    ].join('\n');
    const subFooter = extractTerminalLiveFooterActivity(realSubagentAfterDone, 8000);
    expect(subFooter).not.toBeNull();
    expect(subFooter!.active).toBe(true);
    expect(subFooter!.mode).toBe('background');
  });
});
