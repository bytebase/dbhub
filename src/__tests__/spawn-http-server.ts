import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { saveAndAwaitReload } from './config-file-reload.js';

export interface SpawnedHttpServer {
  port: number;
  /** Root URL on the host the server was reached at */
  baseUrl: string;
  /** Everything the server has written to stdout/stderr so far */
  logs: string[];
  /**
   * Save `toml` as the configuration file and wait for the server to act on
   * it: `reloaded` when it became the live configuration, `rejected` when the
   * server kept the one it had. Only for a server started with `config`.
   */
  reload(toml: string): Promise<'reloaded' | 'rejected'>;
  /** Kill the server and remove its database file and working directory */
  stop(): Promise<void>;
}

export interface SpawnHttpServerOptions {
  /**
   * Passed as DBHUB_HOST and used to reach the server. Omitted, the server
   * binds its default and is reached through localhost.
   */
  bindHost?: string;
  /** The database to serve, through the DSN env var, in place of the SQLite file */
  dsn?: string;
  /**
   * A TOML configuration to serve in place of a DSN: written into the server's
   * directory and passed as `--config`, so the server watches it for changes.
   */
  config?: string;
  /** More environment variables, over the ones set here */
  env?: Record<string, string>;
  /** More command-line flags */
  args?: string[];
}

/**
 * Start DBHub's HTTP transport as a child process on a random port and wait
 * until it answers. With no `dsn` and no `config` it serves a fresh SQLite
 * file named by the DSN env var.
 */
export async function spawnHttpServer(options: SpawnHttpServerOptions = {}): Promise<SpawnedHttpServer> {
  const { bindHost, dsn, config } = options;
  const host = bindHost ?? 'localhost';
  const dbPath = path.join(os.tmpdir(), `dbhub_http_test_${Date.now()}_${Math.random().toString(36).slice(2, 11)}.db`);

  // The server discovers ./dbhub.toml relative to its own cwd, and TOML config
  // outranks the DSN env var below. Running from the repo root would therefore
  // silently ignore DSN and connect to whatever a developer's local (gitignored)
  // dbhub.toml names, so the server would fail to start on any machine that has
  // one. Spawn from an empty directory to isolate config discovery.
  const isolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dbhub_http_cwd_'));
  const configPath = path.join(isolatedCwd, 'dbhub.toml');
  if (config !== undefined) {
    fs.writeFileSync(configPath, config);
  }

  // Invoke tsx directly via node rather than `pnpm dev`: `pnpm dev` runs the
  // backend and the Vite frontend under `concurrently`, and the frontend is both
  // unnecessary here and leaked a stray dev server on every run. It also avoids
  // pnpm.cmd resolution issues on Windows.
  const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const entry = path.resolve(process.cwd(), 'src', 'index.ts');

  const args = [
    tsxCli,
    entry,
    '--transport=http',
    ...(config !== undefined ? [`--config=${configPath}`] : []),
    ...(options.args ?? []),
  ];
  const serverProcess = spawn(process.execPath, args, {
    cwd: isolatedCwd,
    env: {
      ...process.env,
      // A configuration file names its own databases.
      ...(config !== undefined ? {} : { DSN: dsn ?? `sqlite://${dbPath}` }),
      PORT: '0', // Let the OS allocate a free port at bind time.
      NODE_ENV: 'test',
      ...(bindHost ? { DBHUB_HOST: bindHost } : {}),
      ...options.env,
    },
    stdio: 'pipe',
  });

  // Retained for the failure message below, and for tests of what the server
  // logs: without the server's own logs, a startup failure surfaces only as a
  // timeout with no indication of the cause.
  const logs: string[] = [];
  serverProcess.stdout?.on('data', (data) => logs.push(data.toString()));
  serverProcess.stderr?.on('data', (data) => logs.push(data.toString()));

  const stop = async (): Promise<void> => {
    if (serverProcess.exitCode === null && serverProcess.signalCode === null) {
      serverProcess.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        // Without clearing this on normal exit, the pending timer keeps
        // the Vitest process alive until the 5s tail elapses.
        const killTimeout = setTimeout(() => {
          serverProcess.kill('SIGKILL');
          resolve();
        }, 5000);
        serverProcess.on('exit', () => {
          clearTimeout(killTimeout);
          resolve();
        });
      });
    }
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(isolatedCwd, { recursive: true, force: true });
  };

  const reload = (toml: string): Promise<'reloaded' | 'rejected'> => {
    if (config === undefined) {
      throw new Error('This server was not started with a configuration file, so it has none to reload');
    }
    return saveAndAwaitReload(configPath, toml, logs);
  };

  // Wait for /healthz to respond on the expected host (poll every 250ms, ~30s total)
  for (let i = 0; i < 120; i++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    if (serverProcess.exitCode !== null || serverProcess.signalCode !== null) break;
    // Wait for the complete line in case the port spans two stderr chunks.
    const bound = logs.join('').match(/HTTP server listening on \S+:(\d+)\r?\n/);
    if (!bound) continue;
    const port = Number(bound[1]);
    const baseUrl = `http://${host}:${port}`;
    try {
      const res = await fetch(`${baseUrl}/healthz`);
      if (res.status === 200) {
        return { port, baseUrl, logs, reload, stop };
      }
    } catch {
      // not ready yet
    }
  }

  await stop();
  throw new Error(`Server did not answer on ${host}. Logs:\n${logs.join('')}`);
}
