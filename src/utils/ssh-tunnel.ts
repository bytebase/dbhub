// `utils` is not detectable as a named export of the CommonJS ssh2 module under ESM,
// so it is read off the default export.
import ssh2, { Client, ConnectConfig, ParsedKey } from 'ssh2';
import { existsSync, readFileSync } from 'fs';
import { Server, createServer } from 'net';
import type { Duplex } from 'stream';
import type { SSHTunnelConfig, SSHTunnelOptions, SSHTunnelInfo, JumpHost } from '../types/ssh.js';
import { resolveSymlink, parseJumpHosts } from './ssh-config-parser.js';
import { fingerprintHostKey } from './ssh-host-key.js';

/** Credentials offered to a single SSH host. */
interface SSHHostAuth {
  password?: string;
  privateKey?: Buffer;
  passphrase?: string;
  /** The key came from ~/.ssh/config rather than explicit DBHub configuration */
  privateKeyDiscovered?: boolean;
  agent?: string;
}

/**
 * SSH Tunnel implementation for secure database connections.
 * Supports ProxyJump for multi-hop SSH connections through bastion/jump hosts.
 */
export class SSHTunnel {
  private clients: { client: Client; ready: boolean }[] = [];
  private chain: Promise<Client> | null = null;
  private localServer: Server | null = null;

  async establish(config: SSHTunnelConfig, options: SSHTunnelOptions): Promise<SSHTunnelInfo> {
    if (this.chain || this.localServer) {
      throw new Error('SSH tunnel is already established');
    }

    const jumpHosts = config.resolvedJumpHosts ?? (config.proxyJump ? parseJumpHosts(config.proxyJump) : []);
    const privateKey = config.privateKey ? this.loadPrivateKey(config.privateKey) : undefined;
    const agent = this.resolveAgent(config.agent);
    if (!config.password && !privateKey && !agent) {
      throw new Error('Either password, privateKey, or an SSH agent (agent or SSH_AUTH_SOCK) must be provided for SSH authentication');
    }

    const connect = () => this.establishChain(jumpHosts, config, privateKey, agent);
    const getClient = () => this.getChain(connect);
    await getClient();
    try {
      return await this.createLocalTunnel(getClient, options);
    } catch (error) {
      this.cleanup();
      throw error;
    }
  }

  /**
   * Pick the SSH agent socket: an explicitly configured one wins over the ambient
   * SSH_AUTH_SOCK. A configured socket that does not exist is an error; a stale
   * SSH_AUTH_SOCK is ignored, since the user never asked DBHub to use it.
   */
  private resolveAgent(configuredAgent: string | undefined): string | undefined {
    if (configuredAgent) {
      if (!this.agentSocketExists(configuredAgent)) {
        throw new Error(`SSH agent socket not found: ${configuredAgent}`);
      }
      return configuredAgent;
    }

    const ambientAgent = process.env.SSH_AUTH_SOCK;
    if (!ambientAgent) {
      return undefined;
    }
    if (!this.agentSocketExists(ambientAgent)) {
      console.warn(`Ignoring SSH_AUTH_SOCK: no SSH agent socket at ${ambientAgent}`);
      return undefined;
    }
    return ambientAgent;
  }

  /**
   * Windows agents are named pipes or Pageant rather than files, so only Unix
   * socket paths are checked.
   */
  private agentSocketExists(agent: string): boolean {
    return process.platform === 'win32' || existsSync(agent);
  }

  /**
   * Why ssh2 would refuse this key, mirroring the checks its connect() runs before
   * trying any auth method, or undefined when the key is usable.
   */
  private unusableKeyReason(privateKey: Buffer, passphrase: string | undefined): string | undefined {
    const parsed: unknown = ssh2.utils.parseKey(privateKey, passphrase);
    if (parsed instanceof Error) {
      return parsed.message;
    }
    const key = (Array.isArray(parsed) ? parsed[0] : parsed) as ParsedKey;
    // Typed as string, but null for a public key, e.g. an IdentityFile pointing at a
    // .pub file (the 1Password way to pick which agent key to offer).
    if ((key.getPrivatePEM() as string | null) === null) {
      return 'not a private key';
    }
    return undefined;
  }

  /**
   * Load an SSH private key, supporting both a file path (with symlink resolution)
   * and base64-encoded key content.
   */
  private loadPrivateKey(key: string): Buffer {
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

  // Concurrent database connections share one login, including during reconnect.
  private getChain(connect: () => Promise<Client>): Promise<Client> {
    if (this.chain) {
      return this.chain;
    }

    const chain: Promise<Client> = connect().then(
      (client) => {
        if (this.chain !== chain) {
          throw new Error('SSH tunnel was closed while connecting');
        }
        client.once('close', () => {
          if (this.chain === chain) {
            console.error('SSH connection lost, reconnecting on the next database connection');
            this.endClients();
          }
        });
        return client;
      },
      (error) => {
        // A cancelled login may settle after another establish() has started.
        if (this.chain === chain) this.endClients();
        throw error;
      }
    );
    this.chain = chain;
    return chain;
  }

  /**
   * Establish a chain of SSH connections through jump hosts.
   * @returns The final SSH client connected to the target host
   */
  private async establishChain(
    jumpHosts: JumpHost[],
    targetConfig: SSHTunnelConfig,
    privateKey: Buffer | undefined,
    agent: string | undefined
  ): Promise<Client> {
    let previousStream: Duplex | undefined;

    // Connect through each jump host
    for (let i = 0; i < jumpHosts.length; i++) {
      const jumpHost = jumpHosts[i];
      const nextHost = jumpHosts[i + 1] ?? { host: targetConfig.host, port: targetConfig.port || 22 };

      // Per-hop credentials: use a hop's own resolved key when it has one, falling
      // back to the target's key otherwise. The target password is always offered as
      // a fallback (as before) — a hop may carry only a default-discovered key, so
      // suppressing the password on "has a key" would break password auth.
      // A hop's own key always comes from ~/.ssh/config.
      const hopAuth: SSHHostAuth = {
        password: targetConfig.password,
        privateKey: jumpHost.privateKey ? this.loadPrivateKey(jumpHost.privateKey) : privateKey,
        passphrase: jumpHost.passphrase ?? targetConfig.passphrase,
        privateKeyDiscovered: jumpHost.privateKey ? true : targetConfig.privateKeyDiscovered,
        agent,
      };

      const client = await this.connectToHost(
        {
          host: jumpHost.host,
          port: jumpHost.port,
          username: jumpHost.username || targetConfig.username,
        },
        hopAuth,
        previousStream,
        `jump host ${i + 1}`,
        targetConfig.keepaliveInterval,
        targetConfig.keepaliveCountMax
      );

      // Forward to the next host
      console.error(`  → Forwarding through ${jumpHost.host}:${jumpHost.port} to ${nextHost.host}:${nextHost.port}`);
      previousStream = await this.forwardTo(client, nextHost.host, nextHost.port);
    }

    // Connect to the final target. Only this host is pinned by hostKeyFingerprints;
    // the connection to it runs end to end through the jump-host streams, so a
    // spoofed jump host cannot impersonate it.
    return this.connectToHost(
      {
        host: targetConfig.host,
        port: targetConfig.port || 22,
        username: targetConfig.username,
        hostKeyFingerprints: targetConfig.hostKeyFingerprints,
      },
      {
        password: targetConfig.password,
        privateKey,
        passphrase: targetConfig.passphrase,
        privateKeyDiscovered: targetConfig.privateKeyDiscovered,
        agent,
      },
      previousStream,
      jumpHosts.length > 0 ? 'target host' : undefined,
      targetConfig.keepaliveInterval,
      targetConfig.keepaliveCountMax
    );
  }

  /**
   * Connect to a single SSH host.
   */
  private connectToHost(
    hostInfo: { host: string; port: number; username: string; hostKeyFingerprints?: string[] },
    auth: SSHHostAuth,
    sock: Duplex | undefined,
    label: string | undefined,
    keepaliveInterval?: number,
    keepaliveCountMax?: number
  ): Promise<Client> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      const connection = { client, ready: false };
      this.clients.push(connection);

      const hostDesc = label || `${hostInfo.host}:${hostInfo.port}`;
      const { password, privateKey, passphrase, agent } = auth;
      const sshConfig: ConnectConfig = {
        host: hostInfo.host,
        port: hostInfo.port,
        username: hostInfo.username,
        password: password || undefined,
        agent,
        sock,
      };

      if (privateKey) {
        // ssh2 throws on a key it cannot parse (e.g. an encrypted key without a
        // passphrase) before trying any other method. A key picked up from
        // ~/.ssh/config is skipped in that case when another method is available,
        // like ssh does. An explicitly configured key still fails loudly.
        const canSkip = auth.privateKeyDiscovered && Boolean(password || agent);
        const unusableReason = canSkip ? this.unusableKeyReason(privateKey, passphrase) : undefined;
        if (unusableReason) {
          console.warn(
            `Skipping unusable SSH private key from ~/.ssh/config for ${hostDesc} (${unusableReason}).`
          );
        } else {
          sshConfig.privateKey = privateKey;
          if (passphrase) {
            sshConfig.passphrase = passphrase;
          }
        }
      }
      // Reject a mismatched key during the handshake, before sending credentials.
      const expectedFingerprints = hostInfo.hostKeyFingerprints;
      let rejectedFingerprint: string | undefined;
      sshConfig.hostVerifier = (key: Buffer): boolean => {
        const fingerprint = fingerprintHostKey(key);
        if (!expectedFingerprints || expectedFingerprints.length === 0) {
          console.error(`SSH host key for ${hostDesc}: ${fingerprint} (not verified)`);
          return true;
        }
        if (expectedFingerprints.includes(fingerprint)) {
          console.error(`SSH host key verified for ${hostDesc}: ${fingerprint}`);
          return true;
        }
        rejectedFingerprint = fingerprint;
        return false;
      };

      if (keepaliveInterval !== undefined) {
        if (Number.isNaN(keepaliveInterval) || keepaliveInterval < 0) {
          console.warn(
            `Invalid SSH keepaliveInterval (${keepaliveInterval}) for ${hostDesc}; ` +
            'keepalive configuration will be ignored.'
          );
        } else if (keepaliveInterval > 0) {
          sshConfig.keepaliveInterval = keepaliveInterval * 1000; // Convert seconds to milliseconds
          sshConfig.keepaliveCountMax = keepaliveCountMax ?? 3;
        }
      }

      const onError = (err: Error) => {
        client.removeListener('ready', onReady);
        client.destroy();
        if (rejectedFingerprint) {
          reject(new Error(
            `SSH host key verification failed for ${hostDesc}: the server presented ` +
            `${rejectedFingerprint}, which does not match ssh_host_key_fingerprint. ` +
            'The host key may have been changed, or the connection may be intercepted.'
          ));
          return;
        }
        reject(new Error(`SSH connection error${label ? ` (${label})` : ''}: ${err.message}`));
      };

      const onReady = () => {
        client.removeListener('error', onError);
        connection.ready = true;
        client.on('error', (err: Error) => {
          console.error(`SSH connection error (${hostDesc}):`, err.message);
        });
        console.error(`SSH connection established: ${hostDesc}`);
        resolve(client);
      };

      client.on('error', onError);
      client.once('ready', onReady);
      // The server can close the connection during login without an 'error' event
      client.once('close', () => {
        if (!connection.ready) reject(new Error(`SSH connection closed before it was ready${label ? ` (${label})` : ''}`));
      });

      client.connect(sshConfig);
    });
  }

  /**
   * Forward a connection through an SSH client to a target host.
   */
  private forwardTo(client: Client, targetHost: string, targetPort: number): Promise<Duplex> {
    return new Promise((resolve, reject) => {
      client.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, stream) => {
        if (err) {
          reject(new Error(`SSH forward error: ${err.message}`));
          return;
        }
        resolve(stream as Duplex);
      });
    });
  }

  /**
   * Create the local server that tunnels connections to the database.
   */
  private createLocalTunnel(
    getClient: () => Promise<Client>,
    options: SSHTunnelOptions
  ): Promise<SSHTunnelInfo> {
    return new Promise((resolve, reject) => {
      let settled = false;

      const server = createServer((localSocket) => {
        localSocket.on('error', (err) => {
          console.error('Local socket error:', err);
        });

        getClient()
          // forwardTo also rejects when ssh2 throws because the connection is gone
          .then((client) => this.forwardTo(client, options.targetHost, options.targetPort))
          .then((stream) => {
            stream.on('error', (err: Error) => {
              console.error('SSH stream error:', err);
              localSocket.end();
            });

            if (localSocket.destroyed) {
              stream.end();
              return;
            }
            localSocket.on('error', () => stream.end());

            // Pipe data between local socket and SSH stream
            localSocket.pipe(stream).pipe(localSocket);
          })
          .catch((err) => {
            console.error('SSH forward error:', err);
            localSocket.destroy();
          });
      });

      this.localServer = server;
      server.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(new Error(`Local server error: ${err.message}`));
        } else {
          // If an error occurs after the tunnel is established, log it and clean up
          console.error('Local server error after tunnel established:', err);
          this.cleanup();
        }
      });

      const localPort = options.localPort || 0;
      server.listen(localPort, '127.0.0.1', () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          if (!settled) {
            settled = true;
            reject(new Error('Failed to get local server address'));
          }
          return;
        }

        console.error(`SSH tunnel established: localhost:${address.port} → ${options.targetHost}:${options.targetPort}`);
        settled = true;
        resolve({
          localPort: address.port,
          targetHost: options.targetHost,
          targetPort: options.targetPort,
        });
      });
    });
  }

  async close(): Promise<void> {
    if (!this.chain && !this.localServer) return;
    this.cleanup();
    console.error('SSH tunnel closed');
  }

  private cleanup(): void {
    this.localServer?.close();
    this.localServer = null;
    this.endClients();
  }

  // Close inner hops first. During login, end() would wait for a server reply.
  private endClients(): void {
    this.chain = null;
    for (const { client, ready } of this.clients.reverse()) {
      try {
        if (ready) client.end();
        else client.destroy();
      } catch {
        // Ignore errors during cleanup
      }
    }
    this.clients = [];
  }
}