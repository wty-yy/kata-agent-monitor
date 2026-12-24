import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthService } from '../src/auth.js';
import { AppDatabase } from '../src/db.js';
import { LocalTmuxDriver } from '../src/drivers/local-tmux.js';
import {
  buildRemoteListPathsCommand,
  listLocalPaths,
  parseRemoteListPathsOutput,
} from '../src/drivers/path-suggest.js';
import { MonitorEngine } from '../src/engine/monitor.js';
import { createServer } from '../src/server.js';

const execFileAsync = promisify(execFile);

function buildFixtureTree(): { root: string; homeDir: string; outsideDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-paths-test-'));
  const homeDir = path.join(root, 'home');
  const outsideDir = path.join(root, 'outside_workspace');

  const dirsToCreate = [
    path.join(homeDir, 'Coding', 'GitHub', 'kata-ai-stack', 'kata-agent-monitor'),
    path.join(homeDir, 'Documents', 'ai_search', 'agent_monitor'),
    path.join(homeDir, 'Projects', 'g1_rl_lab'),
    path.join(homeDir, 'Projects', 'node_modules', 'fake_agent_mon'),
    path.join(homeDir, 'Projects', '.git', 'fake_kata'),
    path.join(homeDir, 'Projects', 'dist', 'fake_g1_rl'),
    path.join(homeDir, 'Projects', '__pycache__', 'fake_agent_mon_py'),
    path.join(homeDir, '.config', 'nvim'),
    path.join(homeDir, '.ssh'),
    path.join(outsideDir, 'nested_external'),
  ];
  for (const d of dirsToCreate) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(homeDir, 'README.md'), 'not a directory\n');

  // Symlink loops + legitimate external symlink
  fs.symlinkSync(homeDir, path.join(homeDir, 'loop_to_home'));
  fs.symlinkSync(path.join(homeDir, 'Coding'), path.join(homeDir, 'Coding', 'loop_self'));
  fs.symlinkSync(outsideDir, path.join(homeDir, 'linked_ws'));

  return { root, homeDir, outsideDir };
}

describe('VSCode-style directory path autocomplete', () => {
  const tempRoots: string[] = [];

  afterEach(() => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists homeDir + immediate non-hidden subdirs for empty, ~, and ~/', async () => {
    const { root, homeDir } = buildFixtureTree();
    tempRoots.push(root);

    for (const q of ['', '~', '~/']) {
      const res = await listLocalPaths(q, { homeDir });
      expect(res.homeDir).toBe(homeDir);
      expect(res.baseDir).toBe(homeDir);
      expect(res.items[0]).toEqual({
        path: homeDir,
        displayPath: '~',
        name: '~',
        matchKind: 'child',
      });
      const names = res.items.map((i) => i.name);
      expect(names).toContain('Coding');
      expect(names).toContain('Documents');
      expect(names).toContain('Projects');
      expect(names).toContain('linked_ws');
      expect(names).not.toContain('.config');
      expect(names).not.toContain('.ssh');
      expect(names).not.toContain('README.md');
    }
  });

  it('supports prefix browsing, trailing slash drill-down, .. parent jump, and hidden dot dirs', async () => {
    const { root, homeDir } = buildFixtureTree();
    tempRoots.push(root);

    const gi = await listLocalPaths('~/Coding/Gi', { homeDir });
    expect(gi.baseDir).toBe(path.join(homeDir, 'Coding'));
    expect(gi.items[0]).toEqual({
      path: path.join(homeDir, 'Coding', 'GitHub'),
      displayPath: '~/Coding/GitHub',
      name: 'GitHub',
      matchKind: 'prefix',
    });

    const absDoc = await listLocalPaths(`${homeDir}/Doc`, { homeDir });
    expect(absDoc.items[0]).toEqual({
      path: path.join(homeDir, 'Documents'),
      displayPath: '~/Documents',
      name: 'Documents',
      matchKind: 'prefix',
    });

    const drill = await listLocalPaths('~/Coding/', { homeDir });
    expect(drill.items.map((i) => i.displayPath)).toContain('~/Coding/GitHub');
    expect(drill.items.every((i) => i.matchKind === 'child')).toBe(true);

    const parentJump = await listLocalPaths('~/Coding/GitHub/..', { homeDir });
    expect(parentJump.baseDir).toBe(path.join(homeDir, 'Coding'));
    expect(parentJump.items.map((i) => i.displayPath)).toContain('~/Coding/GitHub');

    const hiddenDot = await listLocalPaths('~/.', { homeDir });
    expect(hiddenDot.items.map((i) => i.displayPath)).toContain('~/.config');
    expect(hiddenDot.items.map((i) => i.displayPath)).toContain('~/.ssh');

    const hiddenPrefix = await listLocalPaths('~/.co', { homeDir });
    expect(hiddenPrefix.items[0]?.displayPath).toBe('~/.config');

    const missing = await listLocalPaths('~/no_such_parent/foo', { homeDir });
    expect(missing.items).toEqual([]);
  });

  it('supports depth-3 segment/middle-substring search, skips ignored dirs, and survives symlink loops', async () => {
    const { root, homeDir } = buildFixtureTree();
    tempRoots.push(root);

    const startedAt = Date.now();
    const agentMon = await listLocalPaths('agent_mon', { homeDir });
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(agentMon.items.map((i) => i.displayPath)).toEqual(['~/Documents/ai_search/agent_monitor']);
    expect(agentMon.items[0].matchKind).toBe('segment');

    // Also works with leading ~/
    const tildeAgentMon = await listLocalPaths('~/agent_mon', { homeDir });
    expect(tildeAgentMon.items.map((i) => i.displayPath)).toEqual([
      '~/Documents/ai_search/agent_monitor',
    ]);

    // Finds kata-ai-stack at depth 3 under ~ and skips .git/fake_kata
    const kata = await listLocalPaths('kata', { homeDir });
    expect(kata.items.map((i) => i.displayPath)).toContain('~/Coding/GitHub/kata-ai-stack');
    expect(kata.items.some((i) => i.path.includes('.git'))).toBe(false);

    // Finds kata-agent-monitor at depth 3 when scoped under ~/Coding/
    const kataScoped = await listLocalPaths('~/Coding/kata-agent', { homeDir });
    expect(kataScoped.items.map((i) => i.displayPath)).toContain(
      '~/Coding/GitHub/kata-ai-stack/kata-agent-monitor'
    );

    // Finds g1_rl_lab and skips dist/fake_g1_rl
    const g1 = await listLocalPaths('g1_rl', { homeDir });
    expect(g1.items.map((i) => i.displayPath)).toEqual(['~/Projects/g1_rl_lab']);

    // Respects limit cap <= 25
    const limited = await listLocalPaths('', { homeDir, limit: 2 });
    expect(limited.items.length).toBe(2);
  });

  it('remote SSH python3 path command matches local semantics safely and resists shell injection', async () => {
    const { root, homeDir } = buildFixtureTree();
    tempRoots.push(root);

    const runRemoteSim = async (query: string, limit = 20) => {
      const cmd = buildRemoteListPathsCommand(query, limit);
      const { stdout } = await execFileAsync('sh', ['-c', cmd], {
        env: { ...process.env, HOME: homeDir },
        encoding: 'utf8',
        timeout: 4000,
      });
      return parseRemoteListPathsOutput(stdout, query);
    };

    const defRes = await runRemoteSim('');
    expect(defRes.homeDir).toBe(homeDir);
    expect(defRes.items[0]?.displayPath).toBe('~');
    expect(defRes.items.map((i) => i.name)).toContain('Coding');
    expect(defRes.items.map((i) => i.name)).not.toContain('.config');

    const segRes = await runRemoteSim('agent_mon');
    expect(segRes.items.map((i) => i.displayPath)).toEqual(['~/Documents/ai_search/agent_monitor']);
    expect(segRes.items[0]?.matchKind).toBe('segment');

    const prefRes = await runRemoteSim('~/Coding/Gi');
    expect(prefRes.items[0]?.displayPath).toBe('~/Coding/GitHub');
    expect(prefRes.items[0]?.matchKind).toBe('prefix');

    const hiddenRes = await runRemoteSim('~/.co');
    expect(hiddenRes.items[0]?.displayPath).toBe('~/.config');

    // Shell metacharacter injection payloads must never execute
    const markerFile = path.join(root, 'pwned');
    const injectRes = await runRemoteSim(`'; touch ${markerFile}; $(touch ${markerFile})`);
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(injectRes.items).toEqual([]);
  });

  it('serves GET /api/hosts/:hostId/paths with auth protection and proper status codes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-paths-api-'));
    tempRoots.push(dir);
    const db = new AppDatabase({ dataDir: dir });
    const monitor = new MonitorEngine({
      db,
      dataDir: dir,
      localDriver: new LocalTmuxDriver({ socketName: `am_unused_${process.pid}` }),
      feishuMonitor: null,
    });
    const auth = new AuthService({ dataDir: dir, envPassword: 'pw' });
    const { app, cleanupWs } = await createServer({
      monitor,
      auth,
      config: {
        host: '127.0.0.1',
        port: 0,
        envPassword: 'pw',
        envSessionSecret: '',
        trustProxy: false,
        dataDir: dir,
        defaultPollIntervalMs: 1500,
        defaultSilenceThresholdMs: 4500,
        webDistDir: path.join(dir, 'no-web'),
      },
    });

    try {
      const unauth = await app.inject({ method: 'GET', url: '/api/hosts/local/paths' });
      expect(unauth.statusCode).toBe(401);

      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { password: 'pw' },
      });
      const cookie = String(login.headers['set-cookie']).split(';')[0];

      const missingHost = await app.inject({
        method: 'GET',
        url: '/api/hosts/nonexistent-host/paths?q=~',
        headers: { cookie },
      });
      expect(missingHost.statusCode).toBe(404);

      const badLimit = await app.inject({
        method: 'GET',
        url: '/api/hosts/local/paths?limit=abc',
        headers: { cookie },
      });
      expect(badLimit.statusCode).toBe(400);

      const okRes = await app.inject({
        method: 'GET',
        url: '/api/hosts/local/paths?q=~&limit=10',
        headers: { cookie },
      });
      expect(okRes.statusCode).toBe(200);
      const body = okRes.json() as {
        homeDir: string;
        baseDir: string;
        query: string;
        items: Array<{ path: string; displayPath: string; name: string; matchKind: string }>;
      };
      expect(body.homeDir).toBe(os.homedir());
      expect(body.items[0]?.displayPath).toBe('~');
      expect(body.items.length).toBeLessThanOrEqual(10);
    } finally {
      await cleanupWs();
      await app.close();
      await monitor.stop();
      db.close();
    }
  });
});
