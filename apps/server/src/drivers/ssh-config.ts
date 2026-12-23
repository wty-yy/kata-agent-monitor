import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SshConfigHost } from '@agent-monitor/shared';

interface MutableHostEntry {
  alias: string;
  hostname?: string;
  user?: string;
  port?: number;
}

function expandTilde(filePath: string): string {
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/')) return path.join(os.homedir(), filePath.slice(2));
  return filePath;
}

function isConcreteHostPattern(pattern: string): boolean {
  if (!pattern) return false;
  if (pattern.startsWith('!')) return false;
  if (pattern.includes('*') || pattern.includes('?')) return false;
  return true;
}

function expandSimpleGlob(patternPath: string): string[] {
  const expanded = expandTilde(patternPath);
  if (!expanded.includes('*') && !expanded.includes('?')) {
    return fs.existsSync(expanded) ? [expanded] : [];
  }

  const dir = path.dirname(expanded);
  const basePattern = path.basename(expanded);
  // Only expand simple filename globs (no recursive ** directory globs)
  if (dir.includes('*') || dir.includes('?')) return [];
  if (!fs.existsSync(dir)) return [];

  const regexStr =
    '^' +
    basePattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.') +
    '$';
  const regex = new RegExp(regexStr);

  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && regex.test(entry.name))
      .map((entry) => path.join(dir, entry.name))
      .sort();
  } catch {
    return [];
  }
}

function splitDirective(line: string): { key: string; value: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;

  // Strip inline comments not inside quotes (SSH config mostly uses full-line comments)
  const match = trimmed.match(/^([A-Za-z0-9_-]+)(?:\s*=\s*|\s+)(.+)$/);
  if (!match) return null;
  const key = match[1].toLowerCase();
  let value = match[2].trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }
  return { key, value };
}

function tokenizeHostPatterns(value: string): string[] {
  const tokens: string[] = [];
  const regex = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(value)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

export function parseSshConfigContent(
  content: string,
  baseDir: string = path.join(os.homedir(), '.ssh'),
  visited: Set<string> = new Set(),
  entriesMap: Map<string, MutableHostEntry> = new Map()
): MutableHostEntry[] {
  let activeAliases: string[] = [];
  let inMatchBlock = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const parsed = splitDirective(rawLine);
    if (!parsed) continue;
    const { key, value } = parsed;

    if (key === 'include') {
      const patterns = tokenizeHostPatterns(value);
      for (const pat of patterns) {
        const resolvedPattern = path.isAbsolute(expandTilde(pat))
          ? expandTilde(pat)
          : path.join(baseDir, pat);
        const matchedFiles = expandSimpleGlob(resolvedPattern);
        for (const incFile of matchedFiles) {
          let real = incFile;
          try {
            real = fs.realpathSync(incFile);
          } catch {
            // Keep incFile
          }
          if (visited.has(real)) continue;
          visited.add(real);
          try {
            const incContent = fs.readFileSync(incFile, 'utf8');
            parseSshConfigContent(incContent, baseDir, visited, entriesMap);
          } catch {
            // Ignore unreadable include file
          }
        }
      }
      continue;
    }

    if (key === 'match') {
      inMatchBlock = true;
      activeAliases = [];
      continue;
    }

    if (key === 'host') {
      inMatchBlock = false;
      const patterns = tokenizeHostPatterns(value);
      activeAliases = patterns.filter(isConcreteHostPattern);
      for (const alias of activeAliases) {
        if (!entriesMap.has(alias)) {
          entriesMap.set(alias, { alias });
        }
      }
      continue;
    }

    if (inMatchBlock || activeAliases.length === 0) continue;

    for (const alias of activeAliases) {
      const entry = entriesMap.get(alias);
      if (!entry) continue;
      // OpenSSH first-match-wins semantics for each host block
      if (key === 'hostname' && entry.hostname === undefined) {
        entry.hostname = value;
      } else if (key === 'user' && entry.user === undefined) {
        entry.user = value;
      } else if (key === 'port' && entry.port === undefined) {
        const portNum = Number.parseInt(value, 10);
        if (Number.isFinite(portNum) && portNum > 0 && portNum <= 65535) {
          entry.port = portNum;
        }
      }
    }
  }

  return Array.from(entriesMap.values());
}

export function parseSshConfig(
  configPath: string = path.join(os.homedir(), '.ssh', 'config'),
  existingHosts: Array<{ name: string; sshHost?: string }> = []
): SshConfigHost[] {
  if (!fs.existsSync(configPath)) return [];

  try {
    const real = fs.realpathSync(configPath);
    const content = fs.readFileSync(configPath, 'utf8');
    const baseDir = path.dirname(configPath);
    const visited = new Set<string>([real]);
    const entries = parseSshConfigContent(content, baseDir, visited);

    const existingKeys = new Set<string>();
    for (const host of existingHosts) {
      if (host.sshHost) existingKeys.add(host.sshHost.trim().toLowerCase());
      if (host.name) existingKeys.add(host.name.trim().toLowerCase());
    }

    return entries.map((entry) => ({
      alias: entry.alias,
      hostname: entry.hostname,
      user: entry.user,
      port: entry.port,
      alreadyAdded:
        existingKeys.has(entry.alias.toLowerCase()) ||
        (entry.hostname ? existingKeys.has(entry.hostname.toLowerCase()) : false),
    }));
  } catch {
    return [];
  }
}
