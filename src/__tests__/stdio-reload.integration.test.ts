import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnStdioServer, type SpawnedStdioServer, type StdioEra } from './spawn-stdio-server.js';

// A stdio server is one instance for the life of the connection, so a reload
// has to replace the tools registered on it. HTTP builds a server per request
// and gets the same from json-rpc-integration.test.ts and reload.test.ts.

const source = (dir: string): string => `[[sources]]\nid = "app"\ndsn = "sqlite://${dir}/app.db"\n\n`;
const executeSql = (extra = ''): string => `[[tools]]\nname = "execute_sql"\nsource = "app"\n${extra}\n`;
const report = (statement: string, extra = ''): string =>
  `[[tools]]\nname = "report"\nsource = "app"\ndescription = "Report"\nstatement = "${statement}"\n${extra}\n`;

/** The configuration every test starts from: a writable execute_sql and one custom tool. */
const base = (dir: string): string => source(dir) + executeSql() + report('SELECT 1 AS answer');

const rows = (result: { body?: any }): unknown[] => result.body.data.statements[0].rows;

/** Wait for the notices expected of a reload already logged, then a little longer for any that should not follow. */
async function noticesAfter(server: SpawnedStdioServer, before: number, expected: number): Promise<number> {
  for (let i = 0; i < 40 && server.notices() - before < expected; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  return server.notices() - before;
}

describe.each<[StdioEra]>([['2025-11-25'], ['2026-07-28']])('stdio reload with a %s client', (era) => {
  let server: SpawnedStdioServer;

  beforeAll(async () => {
    server = await spawnStdioServer({ toml: base, era, subscribe: true });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
  });

  /** Put the starting configuration back, whatever the test before left. */
  async function reset(): Promise<void> {
    expect(await server.reload(base(server.dir))).toBe('reloaded');
    expect(await server.listToolNames()).toEqual(['execute_sql', 'report']);
  }

  it('lists the new set of tools, and sends one notice for the reload', async () => {
    await reset();
    const before = server.notices();

    expect(
      await server.reload(base(server.dir) + `[[tools]]\nname = "search_objects"\nsource = "app"\n`)
    ).toBe('reloaded');

    // One notice, though the reload removed two tools and registered three.
    expect(await noticesAfter(server, before, 1)).toBe(1);
    expect(await server.listToolNames()).toEqual(['execute_sql', 'report', 'search_objects']);
    expect((await server.callTool('search_objects', { object_type: 'table' })).body.success).toBe(true);
  }, 30_000);

  it('does not know a tool the reload removed', async () => {
    await reset();
    expect(rows(await server.callTool('report'))).toEqual([{ answer: 1 }]);

    expect(await server.reload(source(server.dir) + executeSql())).toBe('reloaded');

    expect(await server.listToolNames()).toEqual(['execute_sql']);
    const removed = await server.callTool('report');
    expect(removed.rejected ?? removed.body).toMatch(/report.*not found/i);
  }, 30_000);

  it('runs a built-in tool under its edited settings', async () => {
    await reset();
    const write = 'CREATE TABLE IF NOT EXISTS notes (body TEXT)';
    expect((await server.callTool('execute_sql', { sql: write })).body.success).toBe(true);

    expect(
      await server.reload(source(server.dir) + executeSql('readonly = true') + report('SELECT 1 AS answer'))
    ).toBe('reloaded');

    const refused = await server.callTool('execute_sql', { sql: 'DROP TABLE notes' });
    expect(refused.isError).toBe(true);
    expect(refused.body.code).toBe('READONLY_VIOLATION');
  }, 30_000);

  it('checks an edited custom tool against its new parameters, and runs its new SQL', async () => {
    await reset();

    const parameter = '[[tools.parameters]]\nname = "value"\ntype = "integer"\ndescription = "A number"';
    expect(
      await server.reload(source(server.dir) + executeSql() + report('SELECT ? AS doubled, 2 AS factor', parameter))
    ).toBe('reloaded');

    // The parameter the edit added is now required...
    const missing = await server.callTool('report');
    expect(missing.rejected ?? (missing.isError && JSON.stringify(missing.body))).toMatch(/value/);
    // ...and the statement that runs is the new one.
    expect(rows(await server.callTool('report', { value: 21 }))).toEqual([{ doubled: 21, factor: 2 }]);
  }, 30_000);

  it('keeps the registered tools when a reload is rejected', async () => {
    await reset();
    const before = server.notices();

    // Two tools of one name: the file is refused as a whole.
    expect(await server.reload(base(server.dir) + report('SELECT 2 AS answer'))).toBe('rejected');

    expect(await noticesAfter(server, before, 0)).toBe(0);
    expect(await server.listToolNames()).toEqual(['execute_sql', 'report']);
    expect(rows(await server.callTool('report'))).toEqual([{ answer: 1 }]);
    // The server goes on watching: a corrected file is served.
    expect(await server.reload(source(server.dir) + executeSql())).toBe('reloaded');
    expect(await server.listToolNames()).toEqual(['execute_sql']);
  }, 30_000);
});

// On 2026-07-28 a notice is sent on a subscription the client opened, never unasked.
describe('stdio reload with a 2026-07-28 client that has not subscribed', () => {
  let server: SpawnedStdioServer;

  beforeAll(async () => {
    server = await spawnStdioServer({ toml: base, era: '2026-07-28' });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
  });

  it('sends no notice, and serves the new tools all the same', async () => {
    expect(await server.reload(source(server.dir) + executeSql())).toBe('reloaded');

    expect(await noticesAfter(server, 0, 0)).toBe(0);
    expect(await server.listToolNames()).toEqual(['execute_sql']);
    const removed = await server.callTool('report');
    expect(removed.rejected ?? removed.body).toMatch(/report.*not found/i);
  }, 30_000);
});

// `--demo` wins over `--config`: the server starts on the demo database, and
// the file is not its configuration. Saving the file must not make it so, or a
// demo session would be moved to whatever databases the file names.
describe('stdio server started with --demo and --config', () => {
  let server: SpawnedStdioServer;

  beforeAll(async () => {
    server = await spawnStdioServer({
      toml: base, era: '2025-11-25', cwd: process.cwd(),
      // Missing values for HTTP-only flags must not prevent stdio startup.
      args: ['--demo', '--host', '--allowed-hosts'],
    });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
  });

  it('reports demo mode on stdio and ignores HTTP options', () => {
    const logs = server.logs.join('');
    expect(logs).toContain('Running in DEMO mode - using sample employee database');
    expect(logs).toContain('[DEMO] - Minimal Database MCP Server');
    expect(logs).toContain('MCP server running on stdio');
    expect(logs).not.toContain('HTTP server listening');
  });

  it('stays on the demo database when the file is saved', async () => {
    const countEmployees = { sql: 'SELECT COUNT(*) AS n FROM employee' };
    expect(await server.listToolNames()).toEqual(['execute_sql', 'search_objects']);
    const employees = rows(await server.callTool('execute_sql', countEmployees));

    server.save(source(server.dir) + executeSql() + report('SELECT 2 AS answer'));
    // Three times the watcher's debounce: a reload would have happened by now.
    await new Promise((resolve) => setTimeout(resolve, 1500));

    expect(server.logs.join('')).not.toContain('Detected change');
    expect(server.notices()).toBe(0);
    expect(await server.listToolNames()).toEqual(['execute_sql', 'search_objects']);
    expect(rows(await server.callTool('execute_sql', countEmployees))).toEqual(employees);
    const fromFile = await server.callTool('report');
    expect(fromFile.rejected ?? fromFile.body).toMatch(/report.*not found/i);
  }, 30_000);
});

// Grants are checked against a token, which only an HTTP request carries.
// A stdio client is whoever started the process, and it is served every tool.
describe('stdio server whose file names principals', () => {
  const alice = (tools: string[]): string =>
    `[[principals]]\nid = "alice"\ntoken = "alice-token"\n\n` +
    `[[iam]]\nsource = "app"\ntools = ${JSON.stringify(tools)}\nmembers = ["alice"]\n`;
  let server: SpawnedStdioServer;

  beforeAll(async () => {
    server = await spawnStdioServer({ toml: (dir) => base(dir) + alice(['report']), era: '2026-07-28' });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
  });

  it('serves every tool, and says that the grants do not apply to it', async () => {
    expect(await server.listToolNames()).toEqual(['execute_sql', 'report']);
    expect(rows(await server.callTool('execute_sql', { sql: 'SELECT 7 AS answer' }))).toEqual([{ answer: 7 }]);

    const logs = server.logs.join('');
    expect(logs).toContain('Access control: 1 principal, 0 groups, 1 grant\n');
    expect(logs).toContain(
      'Access control: grants restrict HTTP callers only. This stdio server serves every tool to its client.\n'
    );
  });

  it('checks the access sections on a reload all the same, and keeps serving every tool', async () => {
    expect(await server.reload(base(server.dir) + alice(['no_such_tool']))).toBe('rejected');
    expect(server.logs.join('')).toContain("tool 1 is not a tool of source 'app'");

    expect(await server.reload(base(server.dir) + alice(['execute_sql']))).toBe('reloaded');
    expect(await server.listToolNames()).toEqual(['execute_sql', 'report']);
  });
});

// Such a tool has no value to run with here: a stdio client is no principal.
describe.each<[StdioEra]>([['2025-11-25'], ['2026-07-28']])('stdio server with a tool that needs a principal (%s)', (era) => {
  const config = (dir: string, extra = ''): string =>
    base(dir) +
    `[[tools]]\nname = "whoami"\nsource = "app"\ndescription = "The caller"\nstatement = "SELECT ? AS caller"\n` +
    `[[tools.parameters]]\nname = "caller"\ntype = "string"\nfrom = "principal.id"\n\n` +
    `[[principals]]\nid = "alice"\ntoken = "alice-token"\n\n` +
    `[[iam]]\nsource = "app"\ntools = ["whoami"]\nmembers = ["alice"]\n${extra}`;
  let server: SpawnedStdioServer;

  beforeAll(async () => {
    server = await spawnStdioServer({ toml: config, era });
  }, 60_000);

  afterAll(async () => {
    await server?.stop();
  });

  it('serves every other tool, before and after a reload, and says so', async () => {
    for (const extra of [`\n[[tools]]\nname = "search_objects"\nsource = "app"\n`, '']) {
      const names = await server.listToolNames();
      expect(names).not.toContain('whoami');
      expect(names).toEqual(expect.arrayContaining(['execute_sql', 'report']));
      const refused = await server.callTool('whoami', { caller: 'alice' });
      expect(refused.rejected ?? refused.body).toMatch(/whoami.*not found/i);

      expect(await server.reload(config(server.dir, extra))).toBe('reloaded');
    }
    expect(await server.listToolNames()).not.toContain('whoami');
    expect(server.logs.join('')).toContain(
      'Access control: grants restrict HTTP callers only. This stdio server serves every other tool to its client.\n'
    );
  }, 30_000);
});
