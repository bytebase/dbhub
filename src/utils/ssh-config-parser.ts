import { readFileSync, realpathSync, statSync } from 'fs';
import { homedir, hostname, userInfo } from 'os';
import { join } from 'path';
import { expandHomeDir } from './home-dir.js';
import SSHConfig from 'ssh-config';
import type { SSHTunnelConfig, JumpHost } from '../types/ssh.js';

type SSHConfigLookupResult = Omit<SSHTunnelConfig, 'username'> & {
  username?: string;
};

/**
 * Default path to the user's SSH config file
 */
export function getDefaultSSHConfigPath(): string {
  return join(homedir(), '.ssh', 'config');
}

/**
 * Default SSH key paths to check if no IdentityFile is specified
 */
const DEFAULT_SSH_KEYS = [
  '~/.ssh/id_rsa',
  '~/.ssh/id_ed25519',
  '~/.ssh/id_ecdsa',
  '~/.ssh/id_dsa'
];

/**
 * The keywords read here or compared by the ssh-config library, keyed by their
 * lower-case form.
 */
const KEYWORDS = new Map(
  ['Host', 'Match', 'HostName', 'User', 'Port', 'IdentityFile', 'HostKeyAlias', 'ProxyJump', 'ProxyCommand'].map(
    (keyword) => [keyword.toLowerCase(), keyword]
  )
);

/**
 * Give the keywords of a parsed config their standard spelling. They are
 * case-insensitive (`Hostname` and `hostname` are common), but the library
 * matches stanzas and returns directives by the spelling in the file. Once
 * ssh-config is at 5.1 or later, `compute(hostAlias, { ignoreCase: true })` can
 * replace this helper. It returns lower-case names, so the reads of `hostConfig`
 * below have to change with it (`hostname`, `user`, ...).
 */
function normalizeKeywords(config: ReturnType<typeof SSHConfig.parse>): void {
  for (const line of config) {
    // A comment has no keyword
    if ('param' in line) {
      line.param = KEYWORDS.get(line.param.toLowerCase()) ?? line.param;
    }
    if ('config' in line) {
      normalizeKeywords(line.config);
    }
  }
}

/**
 * The ssh-config library types every directive as `string | string[]`: a
 * directive that may repeat (IdentityFile) comes back as a list. Take the
 * first entry, as `ssh` does for the directives read here. IdentityFile itself
 * is read as a list, see parseSSHConfig.
 */
function firstValue(value: string | string[]): string {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Expand the tokens OpenSSH accepts in `HostName`: `%h` is the host name being
 * looked up (the alias) and `%%` is a literal `%`. This is what makes a stanza
 * like `Host *.prod` / `HostName %h.internal.example.com` work.
 */
function expandHostNameTokens(hostName: string, hostAlias: string): string {
  return hostName.replace(/%([%h])/g, (_, token: string) => (token === '%' ? '%' : hostAlias));
}

/**
 * Expand the tokens OpenSSH accepts in `IdentityFile` (TOKENS in ssh_config(5)),
 * so that entries like `%d/.ssh/id_%h` or `~/.ssh/%r@%h` point at the same file
 * as they do for `ssh`. `%p`, `%r` and `%j` come from the stanza's own `Port`,
 * `User` and `ProxyJump`, not from a value given elsewhere (a TOML `ssh_port`,
 * say). `%C` (a hash of the connection) is not expanded, and neither is `%r`
 * when the stanza has no `User` (a ProxyJump hop takes it from the target) or
 * `%j` when the `ProxyJump` cannot be read; an entry left with a token in it
 * won't name an existing file, so it is passed over.
 */
function expandIdentityFileTokens(
  identityFile: string,
  target: { host: string; alias: string; port?: number; user?: string; hostKeyAlias?: string; proxyJump?: string }
): string {
  return identityFile.replace(/%(.)/g, (match, token: string) => {
    switch (token) {
      case '%': return '%';
      case 'd': return homedir();
      case 'u': return userInfo().username;
      case 'i': return String(userInfo().uid);
      case 'l': return hostname();
      case 'L': return hostname().split('.')[0];
      case 'h': return target.host;
      case 'n': return target.alias;
      case 'k': return target.hostKeyAlias ?? target.alias;
      case 'p': return String(target.port ?? 22);
      case 'r': return target.user ?? match;
      case 'j': return jumpHostToken(target.proxyJump) ?? match;
      default: return match;
    }
  });
}

/**
 * What `%j` stands for: the host name of the hop that connects to the target,
 * which is the last of a `ProxyJump` list, without its user, port or `ssh://`.
 * Nothing when there is no `ProxyJump` or it is `none`. Undefined when the
 * directive cannot be read.
 */
function jumpHostToken(proxyJump: string | undefined): string | undefined {
  try {
    const hops = parseJumpHosts(proxyJump ?? '');
    return hops[hops.length - 1]?.host ?? '';
  } catch {
    return undefined;
  }
}

/**
 * Resolve a path, following symlinks if necessary.
 * This is particularly important on Windows where .ssh directory
 * may be a directory junction or symbolic link.
 * @param filePath The path to resolve (may contain ~)
 * @returns The resolved real path, or the expanded path if resolution fails
 */
export function resolveSymlink(filePath: string): string {
  const expandedPath = expandHomeDir(filePath);
  try {
    return realpathSync(expandedPath);
  } catch {
    // If realpathSync fails (e.g., file doesn't exist),
    // fall back to the expanded path
    return expandedPath;
  }
}

/**
 * Check if a path points to an existing file.
 *
 * This function uses {@link statSync} and will follow symlinks. It does not
 * require the path to be pre-resolved; any path accepted by {@link statSync}
 * can be used.
 *
 * @param filePath Path to check for an existing file
 */
function isFile(filePath: string): boolean {
  try {
    const stat = statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Find the first existing SSH key from default locations.
 * Resolves symlinks and returns the real path if found.
 */
function findDefaultSSHKey(): string | undefined {
  for (const keyPath of DEFAULT_SSH_KEYS) {
    const resolvedPath = resolveSymlink(keyPath);
    if (isFile(resolvedPath)) {
      return resolvedPath;
    }
  }
  return undefined;
}

/**
 * Parse SSH config file and extract configuration for a specific host
 * @param hostAlias The host alias to look up in the SSH config
 * @param configPath Path to SSH config file
 * @param options.requireUser When true (default), return null unless a `User` is
 *   resolved. ProxyJump alias hops pass `false` because they inherit the username
 *   from the target connection.
 * @returns SSH tunnel configuration or null if not found
 */
export function parseSSHConfig(
  hostAlias: string,
  configPath: string
): SSHTunnelConfig | null;
export function parseSSHConfig(
  hostAlias: string,
  configPath: string,
  options: { requireUser?: true }
): SSHTunnelConfig | null;
export function parseSSHConfig(
  hostAlias: string,
  configPath: string,
  options: { requireUser: false }
): SSHConfigLookupResult | null;
export function parseSSHConfig(
  hostAlias: string,
  configPath: string,
  options: { requireUser?: boolean } = {}
): SSHConfigLookupResult | null {
  const { requireUser = true } = options;

  // Resolve symlinks in the config path (important for Windows where .ssh may be a junction)
  const sshConfigPath = resolveSymlink(configPath);

  // Check if SSH config file exists
  if (!isFile(sshConfigPath)) {
    return null;
  }

  try {
    // Read and parse SSH config file
    const configContent = readFileSync(sshConfigPath, 'utf8');
    const config = SSHConfig.parse(configContent);
    normalizeKeywords(config);

    // Find configuration for the specified host
    const hostConfig = config.compute(hostAlias);

    // Check if we have a valid config (not just Include directives). A host counts as
    // configured if it sets any meaningful directive — not only HostName/User — since
    // ProxyJump aliases often define just Port/IdentityFile/ProxyJump and inherit the
    // hostname (the alias) and username (from the target).
    if (
      !hostConfig ||
      (!hostConfig.HostName && !hostConfig.User && !hostConfig.Port && !hostConfig.IdentityFile && !hostConfig.ProxyJump)
    ) {
      return null;
    }

    // Extract SSH configuration parameters
    const sshConfig: Partial<SSHConfigLookupResult> = {};

    // Host (required)
    if (hostConfig.HostName) {
      sshConfig.host = expandHostNameTokens(firstValue(hostConfig.HostName), hostAlias);
    } else {
      // If no HostName specified, use the host alias itself
      sshConfig.host = hostAlias;
    }

    // Port (optional, default will be 22)
    if (hostConfig.Port) {
      sshConfig.port = parseInt(firstValue(hostConfig.Port), 10);
    }

    // User (required)
    if (hostConfig.User) {
      sshConfig.username = firstValue(hostConfig.User);
    }

    // IdentityFile (private key)
    if (hostConfig.IdentityFile) {
      // SSH config can have multiple IdentityFile entries, in this stanza or from
      // several matching ones. Like `ssh`, pass over the files that don't exist.
      const target = {
        host: sshConfig.host ?? hostAlias,
        alias: hostAlias,
        port: sshConfig.port,
        user: sshConfig.username,
        hostKeyAlias: hostConfig.HostKeyAlias ? firstValue(hostConfig.HostKeyAlias) : undefined,
        proxyJump: hostConfig.ProxyJump ? firstValue(hostConfig.ProxyJump) : undefined,
      };
      const identityFiles = [hostConfig.IdentityFile]
        .flat()
        .map((identityFile) => expandIdentityFileTokens(identityFile, target));

      // Resolve symlinks (important for Windows where .ssh may be a junction)
      sshConfig.privateKey = identityFiles.map(resolveSymlink).find(isFile);
    }

    // If no IdentityFile specified or found, try default SSH keys
    if (!sshConfig.privateKey) {
      const defaultKey = findDefaultSSHKey();
      if (defaultKey) {
        sshConfig.privateKey = defaultKey;
      }
    }
    if (sshConfig.privateKey) {
      sshConfig.privateKeyDiscovered = true;
    }

    // ProxyJump support for multi-hop SSH connections
    if (hostConfig.ProxyJump) {
      sshConfig.proxyJump = firstValue(hostConfig.ProxyJump);
    }

    // ProxyCommand is not supported (requires shell execution)
    if (hostConfig.ProxyCommand) {
      console.error('Warning: ProxyCommand in SSH config is not supported by DBHub. Use ProxyJump instead.');
    }

    // Validate that we have minimum required fields. Top-level `ssh_host` resolution
    // requires a username; ProxyJump alias hops can inherit it from the target.
    if (!sshConfig.host || (requireUser && !sshConfig.username)) {
      return null;
    }

    return requireUser
      ? sshConfig as SSHTunnelConfig
      : sshConfig as SSHConfigLookupResult;
  } catch (error) {
    console.error(`Error parsing SSH config: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/**
 * Check if a string looks like an SSH host alias (not an IP or domain)
 * This is a heuristic to determine if we should look up the host in SSH config
 */
export function looksLikeSSHAlias(host: string): boolean {
  // If it contains dots, it's likely a domain or IP
  if (host.includes('.')) {
    return false;
  }

  // If it's all numbers (with possible colons for IPv6), it's likely an IP
  if (/^[\d:]+$/.test(host)) {
    return false;
  }

  // Check for IPv6 addresses with hex characters
  if (/^[0-9a-fA-F:]+$/.test(host) && host.includes(':')) {
    return false;
  }

  // Otherwise, treat it as a potential SSH alias
  return true;
}

/**
 * Validate a port number and throw an error if invalid
 * @param port The port number to validate
 * @param jumpHostStr The original jump host string for error messages
 * @throws Error if port is invalid (NaN, <= 0, or > 65535)
 */
function validatePort(port: number, jumpHostStr: string): void {
  if (isNaN(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid port number in "${jumpHostStr}": port must be between 1 and 65535`);
  }
}

/**
 * Parse a ProxyJump hop as [user@]host[:port] or ssh://[user@]host[:port].
 * Examples:
 *   - "bastion.example.com" -> { host: "bastion.example.com", port: 22 }
 *   - "admin@bastion.example.com" -> { host: "bastion.example.com", port: 22, username: "admin" }
 *   - "bastion.example.com:2222" -> { host: "bastion.example.com", port: 2222 }
 *   - "admin@bastion.example.com:2222" -> { host: "bastion.example.com", port: 2222, username: "admin" }
 *
 * @param jumpHostStr The jump host string to parse
 * @returns Parsed JumpHost object
 * @throws Error if the input is empty or results in an empty/invalid host
 */
export function parseJumpHost(jumpHostStr: string): JumpHost {
  return parseJumpHostToken(jumpHostStr).hop;
}

// Alias resolution must distinguish an omitted port from an explicit :22.
function parseJumpHostToken(jumpHostStr: string): { hop: JumpHost; hasExplicitPort: boolean } {
  let username: string | undefined;
  let host: string;
  let port: number | undefined;

  let remaining = jumpHostStr.trim();

  // Validate input is not empty
  if (!remaining) {
    throw new Error('Jump host string cannot be empty');
  }

  // An SSH URI uses the same user, host and port syntax, with an optional final slash.
  const isUri = /^ssh:\/\//i.test(remaining);
  if (isUri) {
    remaining = remaining.slice('ssh://'.length).replace(/\/$/, '');
    if (/[/?#]/.test(remaining)) {
      throw new Error('Invalid ProxyJump URI: expected ssh://[user@]host[:port]');
    }
  }

  // Extract username if present (user@...). Like OpenSSH, split at the last
  // '@', so a user name that holds one (alice@corp.example) stays whole.
  const atIndex = remaining.lastIndexOf('@');
  if (atIndex !== -1) {
    const extractedUsername = remaining.substring(0, atIndex).trim();
    // Only set username if non-empty (handles case like "@host" or " @host")
    if (extractedUsername) {
      try {
        username = isUri ? decodeURIComponent(extractedUsername) : extractedUsername;
      } catch {
        throw new Error('Invalid percent-encoding in ProxyJump URI username');
      }
    }
    remaining = remaining.substring(atIndex + 1);
  }

  // Extract port if present (...:port)
  // Be careful with IPv6 addresses like [::1]:22
  if (remaining.startsWith('[')) {
    // IPv6 address in brackets
    const closeBracket = remaining.indexOf(']');
    if (closeBracket !== -1) {
      host = remaining.substring(1, closeBracket);
      const afterBracket = remaining.substring(closeBracket + 1);
      if (afterBracket.startsWith(':')) {
        const parsedPort = parseInt(afterBracket.substring(1), 10);
        validatePort(parsedPort, jumpHostStr);
        port = parsedPort;
      }
    } else {
      // Malformed IPv6 address: missing closing bracket
      throw new Error(`Invalid ProxyJump host "${jumpHostStr}": missing closing bracket in IPv6 address`);
    }
  } else {
    // Regular hostname or IPv4
    const lastColon = remaining.lastIndexOf(':');
    if (lastColon !== -1) {
      const potentialPort = remaining.substring(lastColon + 1);
      // Only treat as port if it's a valid number
      if (/^\d+$/.test(potentialPort)) {
        host = remaining.substring(0, lastColon);
        const parsedPort = parseInt(potentialPort, 10);
        validatePort(parsedPort, jumpHostStr);
        port = parsedPort;
      } else {
        host = remaining;
      }
    } else {
      host = remaining;
    }
  }

  // Validate that host is non-empty
  if (!host) {
    throw new Error(`Invalid jump host format: "${jumpHostStr}" - host cannot be empty`);
  }

  return { hop: { host, port: port ?? 22, username }, hasExplicitPort: port !== undefined };
}

/**
 * Parse a ProxyJump string into an array of JumpHost objects.
 * ProxyJump can be a comma-separated list of hosts for multi-hop connections.
 *
 * @param proxyJump The ProxyJump string (e.g., "jump1.example.com,user@jump2.example.com:2222")
 * @returns Array of parsed JumpHost objects in connection order
 */
export function parseJumpHosts(proxyJump: string): JumpHost[] {
  if (!proxyJump || proxyJump.trim() === '' || proxyJump.toLowerCase() === 'none') {
    return [];
  }

  return proxyJump
    .split(',')
    .map(s => s.trim())
    .filter(s => s.length > 0)
    .map(parseJumpHost);
}

/**
 * Resolve a ProxyJump string into a fully-resolved jump-host chain.
 *
 * Unlike {@link parseJumpHosts} (which treats every hop literally),
 * this resolves any hop that is a `~/.ssh/config` Host
 * alias through {@link parseSSHConfig}, so each hop carries its own real
 * HostName/User/Port/IdentityFile — matching how OpenSSH connects. Aliases whose
 * own stanza has a `ProxyJump` are expanded recursively and prepended, so a
 * target with `ProxyJump a,b` where `a` has `ProxyJump x` resolves to
 * `x -> a -> b`. An explicit `user@`/`:port` on the token overrides the config.
 *
 * Non-alias tokens (FQDNs/IPs) and aliases absent from the config fall back to
 * literal parsing, preserving prior behavior for explicit `ssh_proxy_jump` specs.
 *
 * @param proxyJump Comma-separated ProxyJump string
 * @param configPath Path to the SSH config file (for alias lookups)
 * @param visited Aliases already on the current resolution path (cycle guard)
 */
export function resolveJumpHosts(
  proxyJump: string,
  configPath: string,
  visited: Set<string> = new Set()
): JumpHost[] {
  if (!proxyJump || proxyJump.trim() === '' || proxyJump.toLowerCase() === 'none') {
    return [];
  }

  const resolved: JumpHost[] = [];

  for (const token of proxyJump.split(',').map((s) => s.trim()).filter((s) => s.length > 0)) {
    const { hop, hasExplicitPort } = parseJumpHostToken(token);

    if (!looksLikeSSHAlias(hop.host)) {
      resolved.push(hop); // literal host — nothing to resolve
      continue;
    }

    if (visited.has(hop.host)) {
      throw new Error(`Cycle detected in SSH ProxyJump chain at alias "${hop.host}"`);
    }

    // Jump-host aliases may omit `User` (inherited from the target), so don't require it.
    const aliasConfig = parseSSHConfig(hop.host, configPath, { requireUser: false });
    if (!aliasConfig) {
      resolved.push(hop); // alias not in config — treat the token literally
      continue;
    }

    // Expand this alias's own jump chain first so it connects before the alias.
    if (aliasConfig.proxyJump) {
      resolved.push(...resolveJumpHosts(aliasConfig.proxyJump, configPath, new Set(visited).add(hop.host)));
    }

    resolved.push({
      host: aliasConfig.host,
      // An explicit `:port` on the token wins; otherwise use the alias's Port (default 22).
      port: hasExplicitPort ? hop.port : aliasConfig.port ?? 22,
      // An explicit `user@` on the token wins; otherwise the alias's User.
      username: hop.username ?? aliasConfig.username,
      privateKey: aliasConfig.privateKey,
      passphrase: aliasConfig.passphrase,
    });
  }

  return resolved;
}
