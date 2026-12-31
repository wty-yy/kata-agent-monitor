import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGY_SLASH_COMMANDS,
  CLAUDE_SLASH_COMMANDS,
  CODEX_SLASH_COMMANDS,
  applySlashCommandSelection,
  extractSlashDraftQuery,
  getSlashAgentBadgeLabel,
  getSlashCommandsForAgent,
  matchSlashCommands,
} from '../slash-commands';

test('getSlashCommandsForAgent returns tailored catalogs per agent and hides for plain shell', () => {
  assert.equal(getSlashCommandsForAgent('agy'), AGY_SLASH_COMMANDS);
  assert.equal(getSlashCommandsForAgent('agy2'), AGY_SLASH_COMMANDS);
  assert.equal(getSlashCommandsForAgent('claude'), CLAUDE_SLASH_COMMANDS);
  assert.equal(getSlashCommandsForAgent('codex'), CODEX_SLASH_COMMANDS);
  assert.equal(getSlashCommandsForAgent('shell').length, 0);
  assert.ok(getSlashCommandsForAgent('generic_agent').length > 0);
});

test('extractSlashDraftQuery activates on leading slash and ignores paths, newlines, and freeform args', () => {
  assert.deepEqual(extractSlashDraftQuery('/', AGY_SLASH_COMMANDS), {
    leadingSpace: '',
    query: '',
  });
  assert.deepEqual(extractSlashDraftQuery('  /us', AGY_SLASH_COMMANDS), {
    leadingSpace: '  ',
    query: 'us',
  });
  // Multi-word command prefix stays active only while matching a known multi-word command
  assert.deepEqual(extractSlashDraftQuery('/swarm b', AGY_SLASH_COMMANDS), {
    leadingSpace: '',
    query: 'swarm b',
  });
  // Freeform prompt arguments close the popup immediately
  assert.equal(extractSlashDraftQuery('/swarm fix mobile layout', AGY_SLASH_COMMANDS), null);
  // Filesystem paths with a second slash never trigger slash commands
  assert.equal(extractSlashDraftQuery('/home/yy/project', AGY_SLASH_COMMANDS), null);
  // Plain text and multi-line drafts never trigger
  assert.equal(extractSlashDraftQuery('hello /usage', AGY_SLASH_COMMANDS), null);
  assert.equal(extractSlashDraftQuery('/usage\nnext line', AGY_SLASH_COMMANDS), null);
  assert.equal(extractSlashDraftQuery('/usage', []), null);
});

test('matchSlashCommands ranks exact, prefix, alias, segment, fuzzy, and Chinese keyword matches cleanly', () => {
  // Empty query returns everyday commands first
  const all = matchSlashCommands('', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(all[0]?.item.command, '/usage');
  assert.equal(all[1]?.item.command, '/compact');

  // Exact match wins over prefix matches
  const exactSwarm = matchSlashCommands('swarm', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(exactSwarm[0]?.item.command, '/swarm');
  assert.equal(exactSwarm[1]?.item.command, '/swarm board');

  // Prefix match ranks closest/shortest command on top
  const usMatches = matchSlashCommands('us', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(usMatches[0]?.item.command, '/usage');
  assert.deepEqual(usMatches[0]?.matchedIndices, [0, 1, 2]);

  // Alias match (`quota` -> `/usage`, `new` -> `/clear`)
  const quotaMatches = matchSlashCommands('quota', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(quotaMatches[0]?.item.command, '/usage');
  assert.equal(quotaMatches[0]?.matchedAlias, '/quota');

  const newMatches = matchSlashCommands('new', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(newMatches[0]?.item.command, '/clear');
  assert.equal(newMatches[0]?.matchedAlias, '/new');

  // Hyphen / space word-segment prefix match
  const meMatches = matchSlashCommands('me', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(meMatches[0]?.item.command, '/grill-me');

  const boardMatches = matchSlashCommands('board', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(boardMatches[0]?.item.command, '/swarm board');

  // Ordered fuzzy subsequence match (`cmp` -> `/compact`, `rsm` -> `/resume`)
  const cmpMatches = matchSlashCommands('cmp', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(cmpMatches[0]?.item.command, '/compact');
  assert.ok((cmpMatches[0]?.matchedIndices.length ?? 0) >= 4);

  const rsmMatches = matchSlashCommands('rsm', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(rsmMatches[0]?.item.command, '/resume');

  // Chinese description keyword match (`/配额` -> `/usage`, `/压缩` -> `/compact`)
  const zhQuota = matchSlashCommands('配额', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(zhQuota[0]?.item.command, '/usage');

  const zhCompact = matchSlashCommands('压缩', AGY_SLASH_COMMANDS, 'zh-CN');
  assert.equal(zhCompact[0]?.item.command, '/compact');
});

test('applySlashCommandSelection appends space only for commands taking arguments', () => {
  const usage = AGY_SLASH_COMMANDS.find((c) => c.command === '/usage')!;
  const swarm = AGY_SLASH_COMMANDS.find((c) => c.command === '/swarm')!;
  assert.equal(applySlashCommandSelection('', usage), '/usage');
  assert.equal(applySlashCommandSelection('', swarm), '/swarm ');
  assert.equal(applySlashCommandSelection(' ', swarm), ' /swarm ');
});

test('getSlashAgentBadgeLabel respects agyVariant and agentKind', () => {
  assert.equal(getSlashAgentBadgeLabel('agy', 'agy2'), 'agy2');
  assert.equal(getSlashAgentBadgeLabel('agy', null), 'agy');
  assert.equal(getSlashAgentBadgeLabel('claude', 'agy2'), 'Claude');
  assert.equal(getSlashAgentBadgeLabel('codex', null), 'Codex');
});
