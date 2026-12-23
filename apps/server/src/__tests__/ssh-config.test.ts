import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseSshConfig, parseSshConfigContent } from '../drivers/ssh-config.js';
import { SshTmuxDriver } from '../drivers/ssh-tmux.js';

describe('SSH config parser', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('parses hosts, skips wildcards and negations, and applies first-match-wins', () => {
    const content = `
# Global defaults
Host *
  ServerAliveInterval 60
  User defaultuser

Host gpu-a100 gpu-backup *.internal !badhost ?single
  HostName 192.0.2.50
  User researcher
  Port 2222

# Duplicate block should not override earlier values
Host gpu-a100
  HostName 192.0.2.99
  User overridden

Host devbox
  HostName=198.51.100.42
  User="alice"
  Port=2200

Match host prod-*
  User root
  HostName 203.0.113.4
`;

    const entries = parseSshConfigContent(content);
    expect(entries).toEqual([
      { alias: 'gpu-a100', hostname: '192.0.2.50', user: 'researcher', port: 2222 },
      { alias: 'gpu-backup', hostname: '192.0.2.50', user: 'researcher', port: 2222 },
      { alias: 'devbox', hostname: '198.51.100.42', user: 'alice', port: 2200 },
    ]);
  });

  it('expands Include globs safely, prevents cycles, and marks alreadyAdded hosts', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ssh-cfg-'));
    dirs.push(root);
    const confDir = path.join(root, 'config.d');
    fs.mkdirSync(confDir, { recursive: true });

    const mainConfig = path.join(root, 'config');
    fs.writeFileSync(
      mainConfig,
      `
Include config.d/*.conf

Host local-lab
  HostName 203.0.113.5
  User lab
`
    );

    // Include back-reference cycle to main config should not loop infinitely
    fs.writeFileSync(
      path.join(confDir, '01-cluster.conf'),
      `
Include ${mainConfig}

Host train-01
  HostName 203.0.113.10
  User trainer
  Port 2201
`
    );

    fs.writeFileSync(
      path.join(confDir, '02-edge.conf'),
      `
Host edge-arm
  HostName 203.0.113.20
`
    );

    const candidates = parseSshConfig(mainConfig, [
      { name: 'Training Node', sshHost: 'train-01' },
      { name: 'Lab Box', sshHost: '203.0.113.5' },
    ]);

    expect(candidates).toEqual([
      {
        alias: 'train-01',
        hostname: '203.0.113.10',
        user: 'trainer',
        port: 2201,
        alreadyAdded: true,
      },
      {
        alias: 'edge-arm',
        hostname: '203.0.113.20',
        user: undefined,
        port: undefined,
        alreadyAdded: false,
      },
      {
        alias: 'local-lab',
        hostname: '203.0.113.5',
        user: 'lab',
        port: undefined,
        alreadyAdded: true,
      },
    ]);
  });

  it('keeps SSH ControlPath well under Unix domain socket limits even with deep data dirs', () => {
    const deepDir = path.join(
      os.tmpdir(),
      'very-long-workspace-directory-name-for-agent-monitor',
      'nested-data-dir',
      'ssh-sockets'
    );
    const driver = new SshTmuxDriver({
      hostId: 'gpu-node-test-id',
      sshHost: 'gpu-node',
      controlDir: deepDir,
    });

    const controlPath = driver.getControlPath();
    // Must leave room for OpenSSH's 17-char temporary bind suffix under Linux's 107-char sun_path limit
    expect(Buffer.byteLength(controlPath)).toBeLessThan(80);
    const ptyArgs = driver.getSshPtyArgs('tmux attach');
    expect(ptyArgs).toContain('ControlMaster=auto');
    expect(ptyArgs).toContain(`ControlPath=${controlPath}`);
    expect(ptyArgs).toContain('ForwardX11=no');
    expect(ptyArgs).toContain('ClearAllForwardings=yes');
  });
});
