import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isIPv6 } from 'node:net';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import SSHConfig from 'ssh-config';
import type { SSHTunnelConfig, JumpHost } from '../types/ssh.js';
import { parsePort } from '../config/port.js';
import { expandHomeDir } from './home-dir.js';

export function getDefaultSSHConfigPath(): string {
  return join(homedir(), '.ssh', 'config');
}

export function resolveSymlink(filePath: string): string {
  const path = expandHomeDir(filePath);
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function looksLikeSSHAlias(host: string): boolean {
  if (host.includes('.') || /^\d+$/.test(host)) return false;
  return !host.includes(':') || !/^[a-f\d:]+$/i.test(host);
}

type Config = ReturnType<typeof SSHConfig.parse>;

// ssh-config 5.0 matches and accumulates directives by their exact spelling.
// Normalize before compute() so mixed-case stanzas keep first-value precedence.
const keywords = new Map(
  ['Host', 'Match', 'HostName', 'User', 'Port', 'IdentityFile', 'HostKeyAlias', 'ProxyJump', 'ProxyCommand']
    .map(key => [key.toLowerCase(), key])
);

function normalizeKeywords(config: Config): void {
  for (const line of config) {
    if ('param' in line) line.param = keywords.get(line.param.toLowerCase()) ?? line.param;
    if ('config' in line) normalizeKeywords(line.config);
  }
}

function firstFile(...paths: string[]): string | undefined {
  for (const path of paths) {
    try {
      const file = resolveSymlink(path);
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
    } catch {
      // Ignore inaccessible files, as with a missing config or IdentityFile.
    }
  }
}

function readConfig(path: string): Config | null {
  try {
    const file = firstFile(path);
    if (!file) return null;
    const config = SSHConfig.parse(readFileSync(file, 'utf8'));
    normalizeKeywords(config);
    return config;
  } catch (error) {
    return reportConfigError(error);
  }
}

function reportConfigError(error: unknown): null {
  console.error(`Error parsing SSH config: ${error instanceof Error ? error.message : String(error)}`);
  return null;
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

type HostSettings = {
  host: string;
  username?: string;
  port?: number;
  proxyJump?: string;
};

// Use the stanza's own values for %p, %r and %j. Leave unknown tokens intact.
function expandIdentityFile(path: string, alias: string, settings: HostSettings, hostKeyAlias?: string): string {
  return path.replace(/%(.)/g, (match, token: string) => {
    switch (token) {
      case '%': return '%';
      case 'd': return homedir();
      case 'u': return userInfo().username;
      case 'i': return String(userInfo().uid);
      case 'l': return hostname();
      case 'L': return hostname().split('.')[0];
      case 'h': return settings.host;
      case 'n': return alias;
      case 'k': return hostKeyAlias ?? alias;
      case 'p': return String(settings.port ?? 22);
      case 'r': return settings.username ?? match;
      case 'j':
        try {
          return parseJumpHosts(settings.proxyJump ?? '').at(-1)?.host ?? '';
        } catch {
          return match;
        }
      default: return match;
    }
  });
}

const defaultKeys = ['~/.ssh/id_rsa', '~/.ssh/id_ed25519', '~/.ssh/id_ecdsa', '~/.ssh/id_dsa'];

function lookup(config: Config | null, alias: string) {
  if (!config) return null;
  let options;
  try {
    options = config.compute(alias);
  } catch (error) {
    return reportConfigError(error);
  }
  const { HostName, User, Port, IdentityFile, ProxyJump, ProxyCommand, HostKeyAlias } = options;
  if (!HostName && !User && !Port && !IdentityFile && !ProxyJump) return null;
  if (ProxyCommand) {
    console.error('Warning: ProxyCommand in SSH config is not supported by DBHub. Use ProxyJump instead.');
  }

  const host = first(HostName)?.replace(/%([%h])/g, (_, token) => token === '%' ? '%' : alias) ?? alias;
  if (!host) return null;
  const port = first(Port);
  const settings: HostSettings = {
    host,
    username: first(User),
    port: port === undefined ? undefined : parsePort(port, 'SSH config Port'),
    proxyJump: first(ProxyJump),
  };
  const identities = typeof IdentityFile === 'string' ? [IdentityFile] : IdentityFile ?? [];
  const paths = identities.map(path => expandIdentityFile(path, alias, settings, first(HostKeyAlias)));
  const privateKey = firstFile(...paths, ...defaultKeys);
  return { ...settings, ...(privateKey && { privateKey, privateKeyDiscovered: true }) };
}

// Only jump hosts can inherit the target's username.
export function parseSSHConfig(alias: string, configPath: string): SSHTunnelConfig | null {
  const settings = lookup(readConfig(configPath), alias);
  return settings?.username ? { ...settings, username: settings.username } : null;
}

// Parse [user@]host[:port] or ssh://[user@]host[:port]. Leave the port
// unset until alias resolution so an explicit :22 overrides the alias's Port.
function parseHop(input: string) {
  let address = input.trim();
  if (!address) throw new Error('Jump host string cannot be empty');

  const uri = /^ssh:\/\//i.test(address);
  if (uri) {
    address = address.slice('ssh://'.length).replace(/\/$/, '');
    if (/[/?#]/.test(address)) throw new Error('Invalid ProxyJump URI: expected ssh://[user@]host[:port]');
  }

  const at = address.lastIndexOf('@');
  let username = at < 0 ? undefined : address.slice(0, at).trim() || undefined;
  if (uri && username) {
    try {
      username = decodeURIComponent(username);
    } catch {
      throw new Error('Invalid percent-encoding in ProxyJump URI username');
    }
  }

  let host = address.slice(at + 1);
  let port: number | undefined;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0) throw new Error(`Invalid ProxyJump host "${input}": missing closing bracket in IPv6 address`);
    const suffix = host.slice(end + 1);
    if (suffix && !suffix.startsWith(':')) throw new Error('Invalid ProxyJump host: expected :port after ]');
    if (suffix) port = parsePort(suffix.slice(1), 'ProxyJump port');
    host = host.slice(1, end);
  } else if (!isIPv6(host)) {
    const colon = host.indexOf(':');
    if (colon >= 0) {
      port = parsePort(host.slice(colon + 1), 'ProxyJump port');
      host = host.slice(0, colon);
    }
  }
  if (!host) throw new Error(`Invalid jump host format: "${input}" - host cannot be empty`);
  return { host, username, port };
}

function jumpTokens(proxyJump: string): string[] {
  if (!proxyJump || proxyJump.trim().toLowerCase() === 'none') return [];
  return proxyJump.split(',').map(token => token.trim()).filter(Boolean);
}

export function parseJumpHost(input: string): JumpHost {
  const hop = parseHop(input);
  return { ...hop, port: hop.port ?? 22 };
}

export function parseJumpHosts(proxyJump: string): JumpHost[] {
  return jumpTokens(proxyJump).map(parseJumpHost);
}

export function resolveJumpHosts(proxyJump: string, configPath: string): JumpHost[] {
  // Read lazily once per chain. Literal hosts never need the user's config.
  let config: Config | null | undefined;
  const resolved: JumpHost[] = [];
  function append(chain: string, ancestors: string[]) {
    for (const token of jumpTokens(chain)) {
      const { host, port, username } = parseHop(token);
      let alias = null;
      if (looksLikeSSHAlias(host)) {
        if (ancestors.includes(host)) throw new Error(`Cycle detected in SSH ProxyJump chain at alias "${host}"`);
        if (config === undefined) config = readConfig(configPath);
        alias = lookup(config, host);
      }
      // A hop's own jumps precede it. Siblings may share a jump host.
      if (alias?.proxyJump) append(alias.proxyJump, [...ancestors, host]);
      resolved.push({
        host: alias?.host ?? host,
        port: port ?? alias?.port ?? 22,
        username: username ?? alias?.username,
        privateKey: alias?.privateKey,
      });
    }
  }
  append(proxyJump, []);
  return resolved;
}
