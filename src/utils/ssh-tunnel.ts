// ssh2 is CommonJS and does not expose utils as a named export under ESM.
import ssh2, { Client, type ConnectConfig, type ParsedKey } from 'ssh2';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { SSHTunnelConfig, SSHTunnelOptions, SSHTunnelInfo, JumpHost } from '../types/ssh.js';
import { resolveSymlink, parseJumpHosts } from './ssh-config-parser.js';
import { fingerprintHostKey } from './ssh-host-key.js';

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
    return readFileSync(resolveSymlink(key));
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
  const parsed: unknown = ssh2.utils.parseKey(privateKey, passphrase);
  if (parsed instanceof Error) return parsed.message;
  const key = (Array.isArray(parsed) ? parsed[0] : parsed) as ParsedKey;
  if (key.getPrivatePEM() === null) return 'not a private key';
}

type Login = Omit<SSHTunnelConfig, 'privateKey'> & { port: number; privateKey?: Buffer };

function connectionOptions(login: Login, jump: JumpHost | undefined, label: string): ConnectConfig {
  const { agent, password, keepaliveInterval, keepaliveCountMax } = login;
  const options: ConnectConfig = {
    host: jump?.host ?? login.host,
    port: jump?.port ?? login.port,
    username: jump?.username || login.username,
    password: password || undefined,
    agent,
  };

  // A jump host's own key comes from ~/.ssh/config. Otherwise inherit the
  // target key and its origin. Only discovered keys with a fallback may be skipped.
  const key = jump?.privateKey ? loadPrivateKey(jump.privateKey) : login.privateKey;
  if (key) {
    const passphrase = jump?.passphrase ?? login.passphrase;
    const discovered = jump?.privateKey || login.privateKeyDiscovered;
    const reason = discovered && (password || agent) && unusableKeyReason(key, passphrase);
    if (reason) {
      console.warn(`Skipping unusable SSH private key from ~/.ssh/config for ${label} (${reason}).`);
    } else {
      options.privateKey = key;
      if (passphrase) options.passphrase = passphrase;
    }
  }

  if (keepaliveInterval !== undefined) {
    if (Number.isNaN(keepaliveInterval) || keepaliveInterval < 0) {
      console.warn(`Invalid SSH keepaliveInterval (${keepaliveInterval}) for ${label}; keepalive configuration will be ignored.`);
    } else if (keepaliveInterval > 0) {
      options.keepaliveInterval = keepaliveInterval * 1000;
      options.keepaliveCountMax = keepaliveCountMax ?? 3;
    }
  }
  return options;
}

function forwardTo(client: Client, host: string, port: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, host, port, (error, stream) => {
      if (error) reject(new Error(`SSH forward error: ${error.message}`));
      else resolve(stream);
    });
  });
}

async function forwardSocket(socket: Socket, getClient: () => Promise<Client>, target: SSHTunnelOptions) {
  socket.on('error', (error) => console.error('Local socket error:', error));
  try {
    const client = await getClient();
    if (socket.destroyed) return;
    const stream = await forwardTo(client, target.targetHost, target.targetPort);
    stream.on('error', (error) => {
      console.error('SSH stream error:', error);
      socket.end();
    });
    if (socket.destroyed) {
      stream.end();
      return;
    }
    socket.once('close', () => stream.end());
    socket.pipe(stream).pipe(socket);
  } catch (error) {
    console.error('SSH forward error:', error);
    socket.destroy();
  }
}

export class SSHTunnel {
  private clients: { client: Client; ready: boolean }[] = [];
  private chain?: Promise<Client>;
  private server?: Server;

  async establish(config: SSHTunnelConfig, target: SSHTunnelOptions): Promise<SSHTunnelInfo> {
    if (this.server) throw new Error('SSH tunnel is already established');

    const jumps = config.resolvedJumpHosts ?? parseJumpHosts(config.proxyJump ?? '');
    const privateKey = config.privateKey ? loadPrivateKey(config.privateKey) : undefined;
    const agent = resolveAgent(config.agent);
    if (!config.password && !privateKey && !agent) {
      throw new Error('Either password, privateKey, or an SSH agent (agent or SSH_AUTH_SOCK) must be provided for SSH authentication');
    }

    const login = { ...config, port: config.port || 22, privateKey, agent };
    const getClient = () => this.getClient(login, jumps);
    const server = createServer((socket) => void forwardSocket(socket, getClient, target));
    this.server = server;
    try {
      await getClient();
      const localPort = await this.listen(server, target.localPort ?? 0);
      const { targetHost, targetPort } = target;
      console.error(`SSH tunnel established: localhost:${localPort} → ${targetHost}:${targetPort}`);
      return { localPort, targetHost, targetPort };
    } catch (error) {
      // A cancelled login can settle after a new establish() has started.
      if (this.server === server) this.cleanup();
      throw error;
    }
  }

  // All database sockets share the same login, including during reconnect.
  private getClient(login: Login, jumps: JumpHost[]): Promise<Client> {
    if (this.chain) return this.chain;
    const chain = this.connectChain(login, jumps).then(
      (client) => {
        if (this.chain !== chain) throw new Error('SSH tunnel was closed while connecting');
        client.once('close', () => {
          if (this.chain !== chain) return;
          console.error('SSH connection lost, reconnecting on the next database connection');
          this.endClients();
        });
        return client;
      },
      (error) => {
        if (this.chain === chain) this.endClients();
        throw error;
      }
    );
    this.chain = chain;
    return chain;
  }

  private async connectChain(login: Login, jumps: JumpHost[]): Promise<Client> {
    const clients = this.clients;
    let sock: Duplex | undefined;
    for (const [index, jump] of jumps.entries()) {
      const client = await this.connect(login, sock, `jump host ${index + 1}`, jump);
      const next = jumps[index + 1] ?? login;
      sock = await forwardTo(client, next.host, next.port);
      // Never add a late hop to a tunnel reopened while forwarding.
      if (this.clients !== clients) {
        sock.destroy();
        throw new Error('SSH tunnel was closed while connecting');
      }
    }
    return this.connect(login, sock, jumps.length ? 'target host' : undefined);
  }

  private connect(login: Login, sock?: Duplex, label?: string, jump?: JumpHost): Promise<Client> {
    const description = label ?? `${login.host}:${login.port}`;
    const options = connectionOptions(login, jump, description);
    options.sock = sock;
    // Fingerprints identify the final SSH host, even through a jump chain.
    const pins = jump ? undefined : login.hostKeyFingerprints;
    const client = new Client();
    const connection = { client, ready: false };
    this.clients.push(connection);
    const suffix = label ? ` (${label})` : '';
    let rejected: string | undefined;
    options.hostVerifier = (key: Buffer) => {
      const fingerprint = fingerprintHostKey(key);
      if (!pins?.length) {
        console.error(`SSH host key for ${description}: ${fingerprint} (not verified)`);
      } else if (pins.includes(fingerprint)) {
        console.error(`SSH host key verified for ${description}: ${fingerprint}`);
      } else {
        rejected = fingerprint;
        return false;
      }
      return true;
    };

    return new Promise((resolve, reject) => {
      client.on('error', (error: Error) => {
        if (connection.ready) {
          console.error(`SSH connection error (${description}):`, error.message);
        } else if (rejected) {
          reject(new Error(
            `SSH host key verification failed for ${description}: the server presented ` +
            `${rejected}, which does not match ssh_host_key_fingerprint. ` +
            'The host key may have been changed, or the connection may be intercepted.'
          ));
        } else {
          reject(new Error(`SSH connection error${suffix}: ${error.message}`));
        }
      });
      client.once('close', () => {
        if (!connection.ready) reject(new Error(`SSH connection closed before it was ready${suffix}`));
      });
      client.once('ready', () => {
        connection.ready = true;
        console.error(`SSH connection established: ${description}`);
        resolve(client);
      });
      client.connect(options);
    });
  }

  private listen(server: Server, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (error: Error) => reject(new Error(`Local server error: ${error.message}`));
      const onClose = () => reject(new Error('SSH tunnel was closed while listening'));
      server.once('error', onError);
      server.once('close', onClose);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', onError);
        server.off('close', onClose);
        server.on('error', (error) => {
          console.error('Local server error after tunnel established:', error);
          if (this.server === server) this.cleanup();
        });
        const address = server.address();
        if (!address || typeof address === 'string') return reject(new Error('Failed to get local server address'));
        resolve(address.port);
      });
    });
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.cleanup();
    console.error('SSH tunnel closed');
  }

  private cleanup(): void {
    this.server?.close();
    this.server = undefined;
    this.endClients();
  }

  private endClients(): void {
    this.chain = undefined;
    // Close inner hops first. During login, end() would wait for a server reply.
    for (const { client, ready } of this.clients.reverse()) {
      try {
        if (ready) client.end();
        else client.destroy();
      } catch {
        // Keep closing the remaining hops.
      }
    }
    this.clients = [];
  }
}
