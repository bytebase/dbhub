import fs from 'fs';

const RELOADED = 'Configuration reloaded:';
const REJECTED = 'Config reload failed, nothing changed:';

/**
 * Save `toml` as a running server's configuration file and wait for the
 * server to act on it: `reloaded` when it became the live configuration,
 * `rejected` when the server kept the one it had.
 *
 * @param logs what the server has written so far, still being appended to
 */
export async function saveAndAwaitReload(
  configPath: string,
  toml: string,
  logs: string[]
): Promise<'reloaded' | 'rejected'> {
  const count = (marker: string): number => logs.join('').split(marker).length - 1;
  const before = { reloaded: count(RELOADED), rejected: count(REJECTED) };
  fs.writeFileSync(configPath, toml);
  // The watcher waits 500 ms for the file to go quiet before it reloads.
  for (let i = 0; i < 200; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (count(RELOADED) > before.reloaded) return 'reloaded';
    if (count(REJECTED) > before.rejected) return 'rejected';
  }
  throw new Error(`The server did not reload its configuration. Logs:\n${logs.join('')}`);
}
