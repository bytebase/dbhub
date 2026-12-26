import fs from 'fs';
import os from 'os';
import path from 'path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

/** The two protocol eras one stdio server serves, by the revision a client opens with. */
export type StdioEra = '2025-11-25' | '2026-07-28';

export interface SpawnedStdioServer {
  client: Client;
  /** The directory holding the configuration file; put database files here. */
  dir: string;
  /** Everything the server has written to stderr so far */
  logs: string[];
  /** How many `notifications/tools/list_changed` the client has received */
  notices(): number;
  /** The names the server lists now, asked for past the client's cache */
  listToolNames(): Promise<string[]>;
  /**
   * Call a tool and return its JSON envelope. `rejected` is the protocol
   * error's message when the server refused the call before the tool ran
   * (an unknown tool, arguments its schema does not accept).
   */
  callTool(name: string, args?: Record<string, unknown>): Promise<{ rejected?: string; isError?: boolean; body?: any }>;
  /** Save `toml` as the configuration file, and wait for nothing */
  save(toml: string): void;
  /**
   * Save `toml` as the configuration file and wait for the server to act on
   * it: `reloaded` when it became the live configuration, `rejected` when the
   * server kept the one it had.
   */
  reload(toml: string): Promise<'reloaded' | 'rejected'>;
  /** Close the connection, which ends the server, and remove its directory */
  stop(): Promise<void>;
}

const RELOADED = 'Configuration reloaded:';
const REJECTED = 'Config reload failed, nothing changed:';

/**
 * Start DBHub's stdio transport as a child process on a TOML configuration
 * file, connected to an MCP client that opens in the given era.
 *
 * @param toml builds the first configuration from the server's directory
 * @param subscribe on 2026-07-28, open the `subscriptions/listen` stream that
 *   tool-list notices arrive on. A 2025-11-25 client is sent them unasked, and
 *   has no such stream to open.
 * @param args more command-line flags, after `--config`
 * @param cwd the server's working directory, in place of its own empty one.
 *   `--demo` needs the repository root: a server run from source finds the
 *   sample database there.
 */
export async function spawnStdioServer(options: {
  toml: (dir: string) => string;
  era: StdioEra;
  subscribe?: boolean;
  args?: string[];
  cwd?: string;
}): Promise<SpawnedStdioServer> {
  // The server's own directory, so a developer's .env files are never read.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dbhub_stdio_')));
  const configPath = path.join(dir, 'dbhub.toml');
  fs.writeFileSync(configPath, options.toml(dir));

  // tsx through node, as spawn-http-server.ts does.
  const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const entry = path.resolve(process.cwd(), 'src', 'index.ts');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [tsxCli, entry, '--transport=stdio', `--config=${configPath}`, ...(options.args ?? [])],
    cwd: options.cwd ?? dir,
    env: { ...(process.env as Record<string, string>), NODE_ENV: 'test' },
    stderr: 'pipe',
  });
  const logs: string[] = [];
  transport.stderr?.on('data', (data) => logs.push(data.toString()));

  // 'legacy' is the plain `initialize` handshake. A pinned revision probes
  // with `server/discover` and fails unless the server offers that revision.
  const client = new Client(
    { name: 'dbhub-stdio-test', version: '0.0.0' },
    { versionNegotiation: { mode: options.era === '2025-11-25' ? 'legacy' : { pin: options.era } } }
  );
  let noticeCount = 0;
  client.setNotificationHandler('notifications/tools/list_changed', () => {
    noticeCount++;
  });

  const stop = async (): Promise<void> => {
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  };

  try {
    await client.connect(transport);
    if (client.getNegotiatedProtocolVersion() !== options.era) {
      throw new Error(`Expected protocol ${options.era}, negotiated ${client.getNegotiatedProtocolVersion()}`);
    }
    // A 2026-07-28 connection is open once the era is known, which can be
    // before the server has read its configuration. An answer means it has.
    await client.listTools(undefined, { cacheMode: 'bypass' });
    if (options.subscribe && options.era === '2026-07-28') {
      await client.listen({ toolsListChanged: true });
    }
  } catch (error) {
    await stop();
    throw new Error(`stdio server did not start: ${(error as Error).message}. Logs:\n${logs.join('')}`);
  }

  const count = (marker: string): number => logs.join('').split(marker).length - 1;

  return {
    client,
    dir,
    logs,
    notices: () => noticeCount,
    listToolNames: async () => (await client.listTools(undefined, { cacheMode: 'bypass' })).tools.map((tool) => tool.name),
    callTool: async (name, args = {}) => {
      try {
        const result: any = await client.callTool({ name, arguments: args });
        const text = result.content?.[0]?.text;
        let body: any = text;
        try {
          body = JSON.parse(text);
        } catch {
          // Not a tool envelope: the SDK's own text for a call it refused.
        }
        return { isError: result.isError === true, body };
      } catch (error) {
        return { rejected: (error as Error).message };
      }
    },
    save: (toml) => fs.writeFileSync(configPath, toml),
    reload: async (toml) => {
      const before = { reloaded: count(RELOADED), rejected: count(REJECTED) };
      fs.writeFileSync(configPath, toml);
      // The watcher waits 500 ms for the file to go quiet before it reloads.
      for (let i = 0; i < 200; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (count(RELOADED) > before.reloaded) return 'reloaded';
        if (count(REJECTED) > before.rejected) return 'rejected';
      }
      throw new Error(`The server did not reload its configuration. Logs:\n${logs.join('')}`);
    },
    stop,
  };
}
