import assert from 'node:assert/strict';
import test from 'node:test';
import type { PaneInfo } from '@agent-monitor/shared';
import {
  SwitchAgyApiError,
  createSwitchAgyApiError,
  fetchHostAgyVariants,
  parseSwitchAgyErrorCode,
  switchPaneAgyAccount,
} from '../api';
import {
  getAgentBadgeClassName,
  getAgentBadgeTone,
  getAgentLabel,
  getAssistantDisplayName,
  getPaneAgentLabel,
  isSwitchableAgyPane,
  matchesPaneSearch,
} from '../format';

function makePane(overrides: Partial<PaneInfo> = {}): PaneInfo {
  return {
    key: 'local::%12',
    hostId: 'local',
    hostName: '本机',
    sessionId: '$1',
    sessionName: 'host',
    windowId: '@7',
    windowIndex: 7,
    windowName: 'agy',
    paneId: '%12',
    paneIndex: 1,
    target: 'host:7.1',
    width: 120,
    height: 40,
    active: true,
    dead: false,
    currentCommand: 'node',
    paneTitle: 'Antigravity',
    currentPath: '/home/yy/Coding',
    pid: 4242,
    isAgent: true,
    agentKind: 'agy',
    agyVariant: null,
    conversationId: '11111111-2222-3333-4444-555555555555',
    conversationTitle: 'Demo Task',
    customAlias: null,
    status: 'idle',
    statusReason: null,
    unread: false,
    pinned: false,
    lastCompletedAt: null,
    lastActivityAt: Date.now(),
    lastReadAt: null,
    latestReply: null,
    enrichmentSource: 'native',
    sourceKind: 'tmux',
    ...overrides,
  };
}

test('getPaneAgentLabel prefers agyVariant for agy* panes including agy3 and agy4+', () => {
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'agy', agyVariant: null })), 'agy');
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'agy', agyVariant: 'agy2' })), 'agy2');
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'agy3', agyVariant: null })), 'agy3');
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'agy', agyVariant: 'agy3' })), 'agy3');
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'agy', agyVariant: 'agy4' })), 'agy4');
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'agy2', agyVariant: 'agy12' })), 'agy12');
  // Invalid agyVariant falls back to agentKind
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'agy2', agyVariant: 'agy1' })), 'agy2');
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'agy3', agyVariant: 'invalid' })), 'agy3');
  // Non-agy panes never adopt agyVariant
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'claude', agyVariant: 'agy2' })), 'claude');
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'codex', agyVariant: 'agy3' })), 'codex');
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'generic_agent', agyVariant: null })), 'agent');
  assert.equal(getPaneAgentLabel(makePane({ agentKind: 'shell', agyVariant: null })), 'shell');
});

test('agy3 and agy4+ receive full agy styling and assistant display names', () => {
  assert.equal(getAgentLabel('agy3'), 'agy3');
  assert.equal(getAgentBadgeTone('agy', true), 'agy');
  assert.equal(getAgentBadgeTone('agy2', true), 'agy');
  assert.equal(getAgentBadgeTone('agy3', true), 'agy');
  assert.equal(getAgentBadgeTone('agy3', false), 'agy');
  assert.equal(getAgentBadgeTone('claude', true), 'agent');
  assert.equal(getAgentBadgeTone('shell', false), 'shell');

  assert.equal(getAgentBadgeClassName('agy3', true), getAgentBadgeClassName('agy', true));
  assert.equal(getAgentBadgeClassName('agy3', true), getAgentBadgeClassName('agy2', true));
  assert.notEqual(getAgentBadgeClassName('agy3', true), getAgentBadgeClassName('shell', false));

  assert.equal(getAssistantDisplayName('agy'), 'Antigravity');
  assert.equal(getAssistantDisplayName('agy', 'agy'), 'Antigravity');
  assert.equal(getAssistantDisplayName('agy2'), 'Antigravity (agy2)');
  assert.equal(getAssistantDisplayName('agy3'), 'Antigravity (agy3)');
  assert.equal(getAssistantDisplayName('agy', 'agy4'), 'Antigravity (agy4)');
  assert.equal(getAssistantDisplayName('claude'), 'Claude Code');

  const agy4Pane = makePane({ agentKind: 'agy', agyVariant: 'agy4' });
  assert.equal(matchesPaneSearch(agy4Pane, 'agy4'), true);
});

test('isSwitchableAgyPane matches backend tmux agy* eligibility rules strictly', () => {
  // Real local tmux panes (agy, agy2, agy3, extra local -L socket)
  assert.equal(isSwitchableAgyPane(makePane({ agentKind: 'agy' })), true);
  assert.equal(isSwitchableAgyPane(makePane({ agentKind: 'agy2', agyVariant: 'agy2' })), true);
  assert.equal(isSwitchableAgyPane(makePane({ agentKind: 'agy3', agyVariant: 'agy3' })), true);
  assert.equal(
    isSwitchableAgyPane(
      makePane({
        key: 'local::sock:trainmon_site_ai:%3',
        paneId: 'sock:trainmon_site_ai:%3',
        tmuxSocket: 'trainmon_site_ai',
        agentKind: 'agy2',
      }),
    ),
    true,
  );
  // Real remote SSH tmux pane
  assert.equal(
    isSwitchableAgyPane(
      makePane({
        key: 'hongjun::%5',
        hostId: 'hongjun',
        hostName: 'hongjun',
        paneId: '%5',
        agentKind: 'agy2',
      }),
    ),
    true,
  );
  // Remote scoped socket is rejected by backend
  assert.equal(
    isSwitchableAgyPane(
      makePane({
        key: 'hongjun::sock:extra:%5',
        hostId: 'hongjun',
        paneId: 'sock:extra:%5',
        agentKind: 'agy',
      }),
    ),
    false,
  );

  // Dead tmux pane cannot be switched
  assert.equal(isSwitchableAgyPane(makePane({ dead: true })), false);

  // Non-tmux sources MUST return false
  assert.equal(
    isSwitchableAgyPane(
      makePane({
        key: 'local::feishu:oc_abc',
        paneId: 'feishu:oc_abc',
        sessionId: '$feishu-agent',
        sessionName: 'feishu-agent',
        sourceKind: 'feishu',
        agentKind: 'agy',
      }),
    ),
    false,
  );
  assert.equal(
    isSwitchableAgyPane(
      makePane({
        key: 'local::agyapp:conv-123',
        paneId: 'agyapp:conv-123',
        sessionId: '$antigravity-app',
        sessionName: 'antigravity-app',
        sourceKind: 'antigravity_app',
        agentKind: 'agy',
      }),
    ),
    false,
  );
  assert.equal(
    isSwitchableAgyPane(
      makePane({
        key: 'local::kitty:1234:5',
        paneId: 'kitty:1234:5',
        sessionId: '$kitty',
        sessionName: 'kitty',
        sourceKind: 'kitty',
        agentKind: 'agy',
      }),
    ),
    false,
  );
  assert.equal(
    isSwitchableAgyPane(
      makePane({
        key: 'local::standalone:9876',
        paneId: 'standalone:9876',
        sessionId: '$standalone',
        sessionName: 'standalone',
        sourceKind: 'standalone',
        agentKind: 'agy',
      }),
    ),
    false,
  );
  // Even if sourceKind were omitted, virtual paneId prefix blocks switching
  assert.equal(
    isSwitchableAgyPane(
      makePane({
        key: 'local::feishu:oc_abc',
        paneId: 'feishu:oc_abc',
        sourceKind: undefined,
        agentKind: 'agy',
      }),
    ),
    false,
  );

  // Non-agy agents in tmux MUST return false
  for (const kind of ['codex', 'claude', 'opencode', 'aider', 'generic_agent', 'shell'] as const) {
    assert.equal(isSwitchableAgyPane(makePane({ agentKind: kind })), false);
  }
});

test('SwitchAgyApiError parses 409 PANE_BUSY, NO_CONVERSATION_ID, SWITCH_IN_PROGRESS and non-2xx errors', async () => {
  assert.equal(parseSwitchAgyErrorCode({ code: 'PANE_BUSY' }), 'PANE_BUSY');
  assert.equal(parseSwitchAgyErrorCode({ code: 'NO_CONVERSATION_ID' }), 'NO_CONVERSATION_ID');
  assert.equal(parseSwitchAgyErrorCode({ code: 'SWITCH_IN_PROGRESS' }), 'SWITCH_IN_PROGRESS');
  assert.equal(parseSwitchAgyErrorCode({ code: 'EXIT_TIMEOUT' }), undefined);
  assert.equal(parseSwitchAgyErrorCode(null), undefined);

  const busyErr = createSwitchAgyApiError(409, {
    error: 'Pane is busy',
    code: 'PANE_BUSY',
  });
  assert.ok(busyErr instanceof SwitchAgyApiError);
  assert.equal(busyErr.status, 409);
  assert.equal(busyErr.code, 'PANE_BUSY');
  assert.equal(busyErr.message, 'Pane is busy');

  // Verify fetchHostAgyVariants and switchPaneAgyAccount HTTP wiring against mocked global fetch
  const origFetch = globalThis.fetch;
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  try {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, init });

      if (url.startsWith('/api/hosts/local/agy-variants')) {
        return new Response(
          JSON.stringify({
            hostId: 'local',
            scannedAt: 1700000000000,
            variants: [
              { name: 'agy', binaryPath: '/home/yy/.local/bin/agy', label: 'a0506565429', sharesConversations: true },
              { name: 'agy2', binaryPath: '/home/yy/.local/bin/agy2', label: 'yy1695651', sharesConversations: true },
              { name: 'agy3', binaryPath: '/home/yy/.local/bin/agy3', label: 'wt116633', sharesConversations: true },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url === '/api/panes/local%3A%3A%2512/switch-agy') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { target?: string; force?: boolean; allowNewSession?: boolean };
        if (body.target === 'agy2' && !body.force) {
          return new Response(
            JSON.stringify({ error: 'Pane is currently busy', code: 'PANE_BUSY' }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.target === 'agy3' && !body.allowNewSession) {
          return new Response(
            JSON.stringify({ error: 'No CID found', code: 'NO_CONVERSATION_ID' }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.target === 'agy4') {
          return new Response(
            JSON.stringify({ error: 'Switch already running', code: 'SWITCH_IN_PROGRESS' }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            ok: true,
            paneKey: 'local::%12',
            fromVariant: 'agy',
            toVariant: body.target,
            conversationId: body.allowNewSession ? null : '11111111-2222-3333-4444-555555555555',
            respawned: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ error: 'Not found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const cached = await fetchHostAgyVariants('local');
    assert.equal(cached.variants.length, 3);
    assert.equal(calls.at(-1)?.url, '/api/hosts/local/agy-variants');

    const refreshed = await fetchHostAgyVariants('local', true);
    assert.equal(refreshed.variants[2]?.name, 'agy3');
    assert.equal(calls.at(-1)?.url, '/api/hosts/local/agy-variants?refresh=1');

    await assert.rejects(
      () => switchPaneAgyAccount('local::%12', { target: 'agy2' }),
      (err: unknown) =>
        err instanceof SwitchAgyApiError &&
        err.status === 409 &&
        err.code === 'PANE_BUSY' &&
        err.message === 'Pane is currently busy',
    );

    const forced = await switchPaneAgyAccount('local::%12', { target: 'agy2', force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.toVariant, 'agy2');

    await assert.rejects(
      () => switchPaneAgyAccount('local::%12', { target: 'agy3' }),
      (err: unknown) =>
        err instanceof SwitchAgyApiError &&
        err.status === 409 &&
        err.code === 'NO_CONVERSATION_ID',
    );

    const newSession = await switchPaneAgyAccount('local::%12', {
      target: 'agy3',
      allowNewSession: true,
    });
    assert.equal(newSession.conversationId, null);

    await assert.rejects(
      () => switchPaneAgyAccount('local::%12', { target: 'agy4' }),
      (err: unknown) =>
        err instanceof SwitchAgyApiError &&
        err.status === 409 &&
        err.code === 'SWITCH_IN_PROGRESS',
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
