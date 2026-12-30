import { existsSync, readFileSync } from 'node:fs';
// ssh2 is CommonJS and does not expose utils as a named export under ESM.
import ssh2, { type ConnectConfig } from 'ssh2';
import type { JumpHost, SSHTunnelConfig } from '../types/ssh.js';
import { MAX_KEEPALIVE_SECONDS, validKeepalive } from './ssh-keepalive.js';
import { toTimeoutMs } from './timeout.js';
import { expandHomeDir } from './home-dir.js';

function resolveAgent(configured?: string): string | undefined {
  const agent = configured || process.env.SSH_AUTH_SOCK;
  if (!agent) return;
  // Windows agents can be named pipes or Pageant.
  if (process.platform === 'win32' || existsSync(agent)) return agent;
  if (configured) throw new Error(`SSH agent socket not found: ${agent}`);
  console.warn(`Ignoring SSH_AUTH_SOCK: no SSH agent socket at ${agent}`);
}

function loadPrivateKey(key: string): Buffer {
  try {
    return readFileSync(expandHomeDir(key));
  } catch {
    const decoded = Buffer.from(key, 'base64');
    if (!decoded.includes('PRIVATE KEY')) {
      throw new Error('SSH key is neither a valid file path nor a base64-encoded private key');
    }
    return decoded;
  }
}

// ssh2 rejects an unusable key before trying any other authentication method.
function unusableKeyReason(privateKey: Buffer, passphrase?: string): string | undefined {
  const parsed = ssh2.utils.parseKey(privateKey, passphrase);
  if (parsed instanceof Error) return parsed.message;
  const key = Array.isArray(parsed) ? parsed[0] : parsed;
  if (key.getPrivatePEM() === null) return 'not a private key';
}

export type Login = Omit<SSHTunnelConfig, 'privateKey'> & { port: number; privateKey?: Buffer };

// Resolve the target key and agent once for the lifetime of the tunnel.
export function prepareSSHLogin(config: SSHTunnelConfig): Login {
  const privateKey = config.privateKey ? loadPrivateKey(config.privateKey) : undefined;
  const agent = resolveAgent(config.agent);
  if (!config.password && !privateKey && !agent) {
    throw new Error('Either password, privateKey, or an SSH agent (agent or SSH_AUTH_SOCK) must be provided for SSH authentication');
  }
  return { ...config, port: config.port || 22, privateKey, agent };
}

export function connectionOptions(login: Login, jump: JumpHost | undefined, label: string): ConnectConfig {
  const { agent, password, keepaliveInterval, keepaliveCountMax = 3 } = login;
  const options: ConnectConfig = {
    host: jump?.host ?? login.host,
    port: jump?.port ?? login.port,
    username: jump?.username || login.username,
    password: password || undefined,
    agent,
  };

  if (keepaliveInterval !== undefined) {
    if (!validKeepalive(keepaliveInterval, MAX_KEEPALIVE_SECONDS) || !validKeepalive(keepaliveCountMax)) {
      console.warn(`Invalid SSH keepalive settings for ${label}; keepalive configuration will be ignored.`);
    } else if (keepaliveInterval > 0) {
      options.keepaliveInterval = toTimeoutMs(keepaliveInterval);
      options.keepaliveCountMax = keepaliveCountMax;
    }
  }

  // A hop inherits the target key and its origin unless it has its own IdentityFile.
  const key = jump?.privateKey ? loadPrivateKey(jump.privateKey) : login.privateKey;
  if (!key) return options;

  const passphrase = jump?.passphrase ?? login.passphrase;
  if ((jump?.privateKey || login.privateKeyDiscovered) && (password || agent)) {
    const reason = unusableKeyReason(key, passphrase);
    if (reason) {
      console.warn(`Skipping unusable SSH private key from ~/.ssh/config for ${label} (${reason}).`);
      return options;
    }
  }
  options.privateKey = key;
  if (passphrase) options.passphrase = passphrase;
  return options;
}
