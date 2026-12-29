import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnHttpServer, type SpawnedHttpServer } from './spawn-http-server.js';

/**
 * Bearer token authentication over HTTP, end to end: which routes ask for a
 * token, what a refused request is told, that every accepted token is let
 * through, and what the token of a named principal reaches. The comparison
 * itself is unit-tested in src/utils/__tests__/auth-token.test.ts, the grants
 * in src/access/__tests__/grants.test.ts, and a reload racing a call in
 * src/config/__tests__/reload.test.ts.
 */

const CONFIG = `
[[sources]]
id = "main"
dsn = "sqlite:///:memory:"
`;

/** The protected routes: the MCP endpoint, the Workbench's API and the Workbench itself. */
const ROUTES: Array<[string, (baseUrl: string, headers: Record<string, string>) => Promise<Response>]> = [
  [
    'POST /mcp',
    (baseUrl, headers) =>
      fetch(`${baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'list-1', method: 'tools/list' }),
      }),
  ],
  ['GET /api/sources', (baseUrl, headers) => fetch(`${baseUrl}/api/sources`, { headers })],
  ['GET /', (baseUrl, headers) => fetch(`${baseUrl}/`, { headers })],
];

/**
 * A request that got past authentication. `/` is answered by the Workbench's
 * built files, which a server run from source may not have, so its status
 * past this point is not asserted.
 */
async function expectAnswered(route: string, response: Response): Promise<void> {
  expect(response.status).not.toBe(401);
  expect(response.headers.get('www-authenticate')).toBeNull();
  if (route === 'GET /') {
    return;
  }
  const text = await response.text();
  expect(response.status, text).toBe(200);
  // The tool's name, which carries the source's ID when there are several sources.
  expect(text).toContain(route === 'POST /mcp' ? '"execute_sql' : '"main"');
}

describe('HTTP without an auth token', () => {
  let server: SpawnedHttpServer;

  beforeAll(async () => {
    // Emptied, so a token exported in the developer's shell does not reach the server.
    server = await spawnHttpServer({ config: CONFIG, env: { DBHUB_AUTH_TOKEN: '' } });
  }, 45000);

  afterAll(async () => {
    await server?.stop();
  });

  it.each(ROUTES)('answers %s with no Authorization header', async (route, request) => {
    await expectAnswered(route, await request(server.baseUrl, {}));
  });
});

describe('HTTP with auth tokens', () => {
  const TOKENS = ['alpha-token', 'beta-token'];
  let server: SpawnedHttpServer;

  beforeAll(async () => {
    server = await spawnHttpServer({ config: CONFIG, env: { DBHUB_AUTH_TOKEN: TOKENS.join(',') } });
  }, 45000);

  afterAll(async () => {
    await server?.stop();
  });

  const REFUSED: Array<[string, Record<string, string>, string]> = [
    ['no Authorization header', {}, 'Missing or malformed Authorization header. Expected: Bearer <token>'],
    [
      'a token without the Bearer scheme',
      { Authorization: TOKENS[0] },
      'Missing or malformed Authorization header. Expected: Bearer <token>',
    ],
    ['a token that is not configured', { Authorization: 'Bearer gamma-token' }, 'Invalid bearer token'],
  ];

  describe.each(ROUTES)('%s', (route, request) => {
    it.each(REFUSED)('refuses %s with 401 and a Bearer challenge', async (_name, headers, message) => {
      const response = await request(server.baseUrl, headers);

      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(await response.json()).toEqual({ error: 'Unauthorized', message });
    });

    it.each(TOKENS)('answers with the token %s', async (token) => {
      await expectAnswered(route, await request(server.baseUrl, { Authorization: `Bearer ${token}` }));
    });
  });

  it('answers /healthz with no token', async () => {
    const response = await fetch(`${server.baseUrl}/healthz`);

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('OK');
  });

  // The tokens belong to the process, not to the file the server watches.
  it('asks for the same tokens after the configuration file is reloaded', async () => {
    const [, listTools] = ROUTES[0];

    expect(await server.reload(`${CONFIG}\n[[tools]]\nname = "search_objects"\nsource = "main"\n`)).toBe('reloaded');

    expect((await listTools(server.baseUrl, {})).status).toBe(401);
    const response = await listTools(server.baseUrl, { Authorization: `Bearer ${TOKENS[1]}` });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    // The edit took effect: the file now lists the source's only tool.
    expect(text).toContain('"search_objects"');
    expect(text).not.toContain('"execute_sql"');
  });
});

/** The two protocol eras the HTTP endpoint serves, by the revision a request names. */
type Era = '2025-11-25' | '2026-07-28';
const ERAS: Era[] = ['2025-11-25', '2026-07-28'];

interface McpAnswer {
  status: number;
  /** The JSON-RPC message, or the server's JSON body when it refused the request before MCP. */
  message: any;
  /** The same, as it was sent */
  text: string;
}

/**
 * Send one MCP request as a client of the given era would. A 2025-era
 * request is answered in an SSE frame and a 2026-07-28 one in plain JSON;
 * both come back as the message itself.
 */
async function mcp(
  server: SpawnedHttpServer,
  era: Era,
  token: string | undefined,
  method: string,
  params: Record<string, unknown> = {}
): Promise<McpAnswer> {
  const modern = era === '2026-07-28';
  const response = await fetch(`${server.baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      ...(modern
        ? {
            'Mcp-Protocol-Version': era,
            'Mcp-Method': method,
            ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
          }
        : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'request-1',
      method,
      params: modern
        ? {
            ...params,
            _meta: {
              'io.modelcontextprotocol/protocolVersion': era,
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': { name: 'http-auth-test', version: '1.0.0' },
            },
          }
        : params,
    }),
  });
  let text = await response.text();
  if (response.headers.get('content-type')?.includes('text/event-stream')) {
    text = text.split('\n').find((line) => line.startsWith('data: '))?.slice('data: '.length) ?? text;
  }
  return { status: response.status, message: JSON.parse(text), text };
}

const listTools = async (server: SpawnedHttpServer, era: Era, token?: string): Promise<any[]> => {
  const answer = await mcp(server, era, token, 'tools/list');
  expect(answer.status, answer.text).toBe(200);
  return answer.message.result.tools;
};

const toolNames = async (server: SpawnedHttpServer, era: Era, token?: string): Promise<string[]> =>
  (await listTools(server, era, token)).map((tool) => tool.name);

const callTool = (server: SpawnedHttpServer, era: Era, token: string | undefined, name: string, args = {}) =>
  mcp(server, era, token, 'tools/call', { name, arguments: args });

const principal = (id: string, token: string): string => `[[principals]]\nid = "${id}"\ntoken = "${token}"\n\n`;

const grant = (source: string, tools: string[], members: string[]): string =>
  `[[iam]]\nsource = "${source}"\ntools = ${JSON.stringify(tools)}\nmembers = ${JSON.stringify(members)}\n\n`;

const INVALID_TOKEN = { error: 'Unauthorized', message: 'Invalid bearer token' };

// Four sources, so that what a principal is not granted has names to leak.
// The MongoDB and Redis ones are lazy: nothing here connects to them.
const SOURCES = `
[[sources]]
id = "main"
dsn = "sqlite:///:memory:"

[[sources]]
id = "ledger"
dsn = "sqlite:///:memory:"

[[sources]]
id = "orders"
dsn = "mongodb://app:secret@127.0.0.1:27017/shop"
lazy = true

[[sources]]
id = "cache"
dsn = "redis://127.0.0.1:6379/0"
lazy = true

`;

describe('HTTP with principals and an operator token', () => {
  const OPERATOR = 'operator-token';
  let server: SpawnedHttpServer;

  beforeAll(async () => {
    server = await spawnHttpServer({
      config:
        SOURCES +
        // Tokens come from the environment, as the documentation recommends.
        principal('alice', '${ALICE_TOKEN}') +
        principal('bob', 'bob-token') +
        principal('carol', 'carol-token') +
        '[[groups]]\nid = "analysts"\nmembers = ["alice"]\n\n' +
        grant('main', ['search_objects'], ['group:analysts']) +
        // The default pair of a MongoDB and of a Redis source, with no [[tools]] entry.
        grant('orders', ['execute_command', 'search_objects'], ['carol']) +
        grant('cache', ['execute_command', 'search_objects'], ['carol']),
      env: { DBHUB_AUTH_TOKEN: OPERATOR, ALICE_TOKEN: 'alice-token' },
    });
  }, 45000);

  afterAll(async () => {
    await server?.stop();
  });

  it('says at startup who is asked for a token and who has no grant', () => {
    const logs = server.logs.join('');

    expect(logs).toContain('Access control: 3 principals, 1 group, 3 grants\n');
    expect(logs).toContain("Access control: principal 'bob' has no grant and can call no tool.\n");
    expect(logs).toContain('Auth: bearer token required (1 operator token via environment variable, 3 principals)\n');
    expect(logs).not.toContain('alice-token');
  });

  describe.each(ROUTES)('%s', (route, request) => {
    it('answers the operator token with everything', async () => {
      await expectAnswered(route, await request(server.baseUrl, { Authorization: `Bearer ${OPERATOR}` }));
    });

    it.each([
      ['no Authorization header', {}, 'Missing or malformed Authorization header. Expected: Bearer <token>'],
      ['a token that is nobody\'s', { Authorization: 'Bearer dave-token' }, 'Invalid bearer token'],
      ['a principal ID in place of its token', { Authorization: 'Bearer alice' }, 'Invalid bearer token'],
    ])('refuses %s with 401', async (_name, headers, message) => {
      const response = await request(server.baseUrl, headers);

      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(await response.json()).toEqual({ error: 'Unauthorized', message });
    });
  });

  // The Workbench and its API show every source's settings and every caller's requests.
  it.each([
    ['GET', '/api/sources'],
    ['GET', '/api/sources/main'],
    ['GET', '/api/requests'],
    ['GET', '/'],
    ['GET', '/assets/index.js'],
    ['POST', '/api/sources'],
  ])('answers a principal token with 403 on %s %s', async (method, path) => {
    const response = await fetch(`${server.baseUrl}${path}`, {
      method,
      headers: { Authorization: 'Bearer alice-token' },
    });

    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(await response.json()).toEqual({
      error: 'Forbidden',
      message: 'This token is for the MCP endpoint (/mcp) only.',
    });
  });

  it('answers /healthz with a principal token, and with none', async () => {
    const withAndWithout: Array<Record<string, string>> = [{ Authorization: 'Bearer alice-token' }, {}];
    for (const headers of withAndWithout) {
      const response = await fetch(`${server.baseUrl}/healthz`, { headers });
      expect(response.status).toBe(200);
    }
  });

  describe.each(ERAS)('on /mcp, with a %s client', (era) => {
    const EVERY_TOOL = [
      'execute_sql_main',
      'search_objects_main',
      'execute_sql_ledger',
      'search_objects_ledger',
      'execute_command_orders',
      'search_objects_orders',
      'execute_command_cache',
      'search_objects_cache',
    ];

    it('lists every tool for the operator', async () => {
      expect(await toolNames(server, era, OPERATOR)).toEqual(EVERY_TOOL);
    });

    it('lists only what a principal is granted, here through a group, and runs it', async () => {
      expect(await toolNames(server, era, 'alice-token')).toEqual(['search_objects_main']);

      const answer = await callTool(server, era, 'alice-token', 'search_objects_main', { object_type: 'table' });

      expect(answer.status, answer.text).toBe(200);
      expect(JSON.parse(answer.message.result.content[0].text)).toMatchObject({ success: true });
    });

    it('shows a principal each tool as the operator sees it', async () => {
      const byName = new Map((await listTools(server, era, OPERATOR)).map((tool) => [tool.name, tool]));

      for (const token of ['alice-token', 'carol-token']) {
        for (const tool of await listTools(server, era, token)) {
          expect(tool).toEqual(byName.get(tool.name));
        }
      }
    });

    // The default pair of a command engine, which no [[tools]] entry names.
    it('lists the tools of a MongoDB and of a Redis source that a rule grants', async () => {
      const tools = await listTools(server, era, 'carol-token');

      expect(tools.map((tool) => tool.name)).toEqual([
        'execute_command_orders',
        'search_objects_orders',
        'execute_command_cache',
        'search_objects_cache',
      ]);
      // Redis has no write mode, and says so to a principal too.
      expect(tools.find((tool) => tool.name === 'execute_command_cache').annotations.readOnlyHint).toBe(true);
      expect(tools.find((tool) => tool.name === 'execute_command_orders').annotations.readOnlyHint).toBe(false);
    });

    it('lists nothing for a principal with no grant', async () => {
      const answer = await mcp(server, era, 'bob-token', 'tools/list');

      expect(answer.status, answer.text).toBe(200);
      expect(answer.message.result.tools).toEqual([]);
    });

    // A tool the caller is not granted is not registered on its server, so
    // the SDK answers for it as it does for a name nobody configured.
    it.each([
      ['alice-token', 'execute_sql_main', 'a tool of a source it has another tool of'],
      ['alice-token', 'execute_sql_ledger', 'a tool of a source it has nothing on'],
      ['bob-token', 'search_objects_main', 'any tool, with no grant at all'],
    ])('answers %s calling %s (%s) as it answers a made-up name', async (token, hidden) => {
      const args = { sql: 'SELECT 1', object_type: 'table' };
      const refused = await callTool(server, era, token, hidden, args);
      const madeUp = await callTool(server, era, token, 'no_such_tool', args);
      const operatorMadeUp = await callTool(server, era, OPERATOR, 'no_such_tool', args);

      expect(refused.message.error).toEqual({ code: -32602, message: `Tool ${hidden} not found` });
      expect(refused.status).toBe(madeUp.status);
      expect(refused.text).toBe(madeUp.text.replace('no_such_tool', hidden));
      expect(madeUp.text).toBe(operatorMadeUp.text);
    });

    it('names no source a principal has nothing on, in a list, an answer or an error', async () => {
      const seen = [
        await mcp(server, era, 'alice-token', 'tools/list'),
        await callTool(server, era, 'alice-token', 'search_objects_main', { object_type: 'schema' }),
        await callTool(server, era, 'alice-token', 'search_objects_main', { object_type: 'table', schema: 'nowhere' }),
        await callTool(server, era, 'alice-token', 'search_objects_main', { object_type: 'no_such_type' }),
        await callTool(server, era, 'alice-token', 'no_such_tool'),
        await mcp(server, era, 'alice-token', 'no/such/method'),
        await mcp(server, era, 'bob-token', 'tools/list'),
      ];

      // Whole words: a 2026-07-28 list carries a `cacheScope` of its own.
      for (const answer of seen) {
        expect(answer.text).not.toMatch(/\bledger\b|\borders\b|\bcache\b|mongodb|redis|execute_/i);
      }
    });

    // A principal's list follows its grants, which a reload can change, so
    // nothing tells its client to keep one. Only 2026-07-28 has the fields.
    it('tells the operator\'s client to cache the tool list, and a principal\'s not to', async () => {
      const operator = (await mcp(server, era, OPERATOR, 'tools/list')).message.result;
      const alice = (await mcp(server, era, 'alice-token', 'tools/list')).message.result;

      if (era === '2026-07-28') {
        expect(operator).toMatchObject({ ttlMs: 300000, cacheScope: 'private' });
        expect(alice).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
      } else {
        expect(operator).not.toHaveProperty('ttlMs');
        expect(alice).not.toHaveProperty('ttlMs');
      }
    });
  });
});

describe('HTTP with principals: who made each call', () => {
  const OPERATOR = 'operator-token';
  let server: SpawnedHttpServer;

  beforeAll(async () => {
    server = await spawnHttpServer({
      config: CONFIG + '\n' + principal('alice', 'alice-token') + grant('main', ['execute_sql'], ['alice']),
      env: { DBHUB_AUTH_TOKEN: OPERATOR },
    });
  }, 45000);

  afterAll(async () => {
    await server?.stop();
  });

  /** The `access` lines the server has logged, and everything it has logged. */
  const accessLines = (): string[] => server.logs.join('').split('\n').filter((line) => line.startsWith('access '));

  /** The request trace, as the operator reads it. */
  async function trace(): Promise<any[]> {
    const response = await fetch(`${server.baseUrl}/api/requests`, { headers: { Authorization: `Bearer ${OPERATOR}` } });
    return ((await response.json()) as { requests: any[] }).requests;
  }

  /** The trace's entry for the one call whose statement holds `marker`. */
  async function tracedCall(marker: string): Promise<any> {
    const matching = (await trace()).filter((request) => request.sql.includes(marker));
    expect(matching).toHaveLength(1);
    return matching[0];
  }

  it.each(ERAS)('logs one line for a principal\'s call and names the principal in the trace (%s)', async (era) => {
    const marker = `no_such_table_${era.replace(/-/g, '_')}`;
    const before = accessLines().length;

    const answer = await callTool(server, era, 'alice-token', 'execute_sql', { sql: `SELECT * FROM ${marker}` });

    expect(JSON.parse(answer.message.result.content[0].text)).toMatchObject({ success: false, code: 'EXECUTION_ERROR' });
    // The outcome is the error's code. Neither the statement nor the database's message is logged.
    expect(accessLines().slice(before)).toEqual([
      expect.stringMatching(/^access principal=alice source=main tool=execute_sql outcome=EXECUTION_ERROR duration_ms=\d+$/),
    ]);
    expect(server.logs.join('')).not.toContain(marker);
    expect(await tracedCall(marker)).toMatchObject({ principal: 'alice', toolName: 'execute_sql', success: false });
  });

  // The SDK checks the arguments against the tool's schema and answers, before any handler runs.
  it.each(ERAS)('records nothing for a call whose arguments the tool\'s schema rejects (%s)', async (era) => {
    const before = { lines: accessLines().length, traced: (await trace()).length };

    const answer = await callTool(server, era, 'alice-token', 'execute_sql', {});

    expect(answer.message.result.isError).toBe(true);
    expect(accessLines()).toHaveLength(before.lines);
    expect(await trace()).toHaveLength(before.traced);
  });

  it('logs no line for the operator\'s call and names no principal in the trace', async () => {
    const before = accessLines().length;

    const answer = await callTool(server, '2025-11-25', OPERATOR, 'execute_sql', { sql: "SELECT 'operator_call_marker'" });

    expect(JSON.parse(answer.message.result.content[0].text)).toMatchObject({ success: true });
    expect(accessLines()).toHaveLength(before);
    expect(await tracedCall('operator_call_marker')).not.toHaveProperty('principal');
  });
});

describe('HTTP with a tool that takes a parameter from the principal', () => {
  const OPERATOR = 'operator-token';
  const TOOLS = `
[[tools]]
name = "execute_sql"
source = "main"

[[tools]]
name = "approve_order"
source = "main"
description = "Approve an order"
statement = "INSERT INTO audit (order_id, actor) SELECT ?, ? WHERE ? <> 13 RETURNING order_id, actor, typeof(actor) AS type"

[[tools.parameters]]
name = "order_id"
type = "integer"
description = "Order to approve"

[[tools.parameters]]
name = "actor"
type = "integer"
from = "principal.claims.employee_id"

[[tools.parameters]]
name = "checked_id"
type = "integer"
description = "The same order"

[[tools]]
name = "whoami"
source = "main"
description = "The caller"
statement = "SELECT ? AS caller"

[[tools.parameters]]
name = "caller"
type = "string"
from = "principal.id"

`;
  const employee = (id: string, number: number): string =>
    `[[principals]]\nid = "${id}"\ntoken = "${id}-token"\nclaims = { employee_id = ${number} }\n\n`;
  const config = (aliceNumber: number): string =>
    `${CONFIG}${TOOLS}${employee('alice', aliceNumber)}${employee('bob', 7)}` +
    grant('main', ['approve_order', 'whoami'], ['alice', 'bob']);
  let server: SpawnedHttpServer;

  beforeAll(async () => {
    server = await spawnHttpServer({ config: config(42), env: { DBHUB_AUTH_TOKEN: OPERATOR } });
    const created = await callTool(server, '2026-07-28', OPERATOR, 'execute_sql', {
      sql: 'CREATE TABLE audit (order_id INTEGER, actor)',
    });
    expect(created.message.result.isError, created.text).toBeFalsy();
  }, 45000);

  afterAll(async () => {
    await server?.stop();
  });

  const rowsOf = (answer: McpAnswer): unknown[] =>
    JSON.parse(answer.message.result.content[0].text).data.statements[0].rows;

  it('says at startup which tools need a principal', () => {
    expect(server.logs.join('')).toContain(
      'Access control: approve_order, whoami need a named HTTP principal. Operator tokens and stdio do not list them.\n'
    );
  });

  it('shows an operator every parameter over the API, with where a bound one comes from and no value', async () => {
    const response = await fetch(`${server.baseUrl}/api/sources/main`, { headers: { Authorization: `Bearer ${OPERATOR}` } });
    const body = await response.text();

    expect(JSON.parse(body).tools.find((tool: { name: string }) => tool.name === 'approve_order').parameters).toEqual([
      { name: 'order_id', type: 'integer', required: true, description: 'Order to approve' },
      {
        name: 'actor',
        type: 'integer',
        required: false,
        description: 'Filled in by DBHub from principal.claims.employee_id',
        from: 'principal.claims.employee_id',
      },
      { name: 'checked_id', type: 'integer', required: true, description: 'The same order' },
    ]);
    const { statement, placeholders } = JSON.parse(body).tools.find((tool: { name: string }) => tool.name === 'approve_order');
    expect(placeholders.map(({ parameter }: { parameter: string }) => parameter)).toEqual(['order_id', 'actor', 'checked_id']);
    expect(placeholders.map(({ start, end }: { start: number; end: number }) => statement.slice(start, end))).toEqual(['?', '?', '?']);
    expect(JSON.stringify(JSON.parse(body).tools.map((tool: object) => ({ ...tool, placeholders: [] })))).not.toMatch(/\b42\b|alice/);
  });

  describe.each(ERAS)('with a %s client', (era) => {
    it('lists the caller\'s own parameters only, and binds the principal\'s claim', async () => {
      const tools = await listTools(server, era, 'alice-token');
      expect(tools.map((tool) => tool.name)).toEqual(['approve_order', 'whoami']);
      expect(Object.keys(tools[0].inputSchema.properties)).toEqual(['order_id', 'checked_id']);
      expect(tools[0].inputSchema.additionalProperties).toBe(false);
      expect(JSON.stringify(tools)).not.toMatch(/actor|employee_id|principal/);

      const args = { order_id: 123, checked_id: 123 };
      const [alice, bob] = await Promise.all([
        callTool(server, era, 'alice-token', 'approve_order', args),
        callTool(server, era, 'bob-token', 'approve_order', args),
      ]);
      expect(rowsOf(alice)).toEqual([{ order_id: 123, actor: 42, type: 'integer' }]);
      expect(rowsOf(bob)).toEqual([{ order_id: 123, actor: 7, type: 'integer' }]);
    });

    it('binds the principal\'s ID, for a tool the caller gives nothing', async () => {
      expect(rowsOf(await callTool(server, era, 'bob-token', 'whoami'))).toEqual([{ caller: 'bob' }]);
    });

    it('refuses a call that supplies the bound parameter', async () => {
      const answer = await callTool(server, era, 'alice-token', 'approve_order', {
        order_id: 123,
        checked_id: 123,
        actor: 99,
      });

      expect(answer.message.result.isError).toBe(true);
      expect(answer.text).toContain('actor');
      const written = await callTool(server, era, OPERATOR, 'execute_sql', { sql: 'SELECT 1 FROM audit WHERE actor = 99' });
      expect(rowsOf(written)).toEqual([]);
    });

    it('neither lists it for an operator nor runs it, before and after a reload', async () => {
      for (const number of [43, 42]) {
        expect(await toolNames(server, era, OPERATOR)).toEqual(['execute_sql']);
        const refused = await callTool(server, era, OPERATOR, 'approve_order', { order_id: 1, checked_id: 1 });
        expect(refused.message.error).toEqual({ code: -32602, message: 'Tool approve_order not found' });

        expect(await server.reload(config(number))).toBe('reloaded');
        // An in-memory source the reload left alone, with its table.
        const answer = await callTool(server, era, 'alice-token', 'approve_order', { order_id: 5, checked_id: 5 });
        expect(rowsOf(answer)).toMatchObject([{ actor: number }]);
      }
    });
  });
});

describe('HTTP with principals, across reloads of the configuration file', () => {
  const MAIN = '[[sources]]\nid = "main"\ndsn = "sqlite:///:memory:"\n\n';
  const BOTH_TOOLS = grant('main', ['execute_sql', 'search_objects'], ['alice']);
  const BOB = principal('bob', 'bob-token') + grant('main', ['search_objects'], ['bob']);
  /** What every case starts from: Alice with both tools, Bob with one. */
  const START = MAIN + principal('alice', 'alice-token') + BOTH_TOOLS + BOB;
  let server: SpawnedHttpServer;

  beforeAll(async () => {
    server = await spawnHttpServer({ config: START, env: { DBHUB_AUTH_TOKEN: '' } });
  }, 45000);

  afterAll(async () => {
    await server?.stop();
  });

  /**
   * Put the starting configuration back, whatever the case before left, so
   * that each case passes when it is run alone or in another order. It works
   * from every state these cases leave, the one with no principal included.
   */
  async function reset(): Promise<void> {
    expect(await server.reload(START)).toBe('reloaded');
    expect(await toolNames(server, '2026-07-28', 'alice-token')).toEqual(['execute_sql', 'search_objects']);
    expect(await toolNames(server, '2026-07-28', 'bob-token')).toEqual(['search_objects']);
  }

  /** What the server logs from here on, so a case reads only what its own reload wrote. */
  const logsFromNow = (): (() => string) => {
    const from = server.logs.join('').length;
    return () => server.logs.join('').slice(from);
  };

  it('asks for a token though no operator token is set', async () => {
    await reset();

    expect(server.logs.join('')).toContain('Auth: bearer token required (no operator token, 2 principals)\n');
    expect((await mcp(server, '2025-11-25', undefined, 'tools/list')).status).toBe(401);
    expect(await toolNames(server, '2025-11-25', 'alice-token')).toEqual(['execute_sql', 'search_objects']);
  });

  it.each(ERAS)('rotates a token with a reload, keeping its grants (%s)', async (era) => {
    await reset();

    expect(await server.reload(MAIN + principal('alice', 'alice-token-2') + BOTH_TOOLS + BOB)).toBe('reloaded');

    const old = await mcp(server, era, 'alice-token', 'tools/list');
    expect(old.status).toBe(401);
    expect(old.message).toEqual(INVALID_TOKEN);
    expect(await toolNames(server, era, 'alice-token-2')).toEqual(['execute_sql', 'search_objects']);
    const ran = await callTool(server, era, 'alice-token-2', 'execute_sql', { sql: 'SELECT 41 + 1 AS answer' });
    expect(ran.text).toContain('42');
    // Nobody else's token moved.
    expect(await toolNames(server, era, 'bob-token')).toEqual(['search_objects']);
  });

  it('keeps the tokens it had when a reload is rejected', async () => {
    await reset();
    const logged = logsFromNow();
    const rejected = MAIN + principal('alice', 'alice-token-2') + grant('main', ['no_such_tool'], ['alice']) + BOB;

    expect(await server.reload(rejected)).toBe('rejected');

    expect(logged()).toContain("[[iam]] entry 1: tool 1 is not a tool of source 'main'.");
    expect((await mcp(server, '2026-07-28', 'alice-token-2', 'tools/list')).status).toBe(401);
    expect(await toolNames(server, '2026-07-28', 'alice-token')).toEqual(['execute_sql', 'search_objects']);
  });

  // A rejected reload leaves the tokens of the running configuration
  // working, so what it logs must not be one of them.
  it('logs no token when a reload puts one where a name belongs', async () => {
    await reset();
    const logged = logsFromNow();

    // A rotation that also names the old token as the rule's member. The
    // file does not define that token any more; the server still accepts it.
    const rotation =
      MAIN + principal('alice', 'rotated-in') + grant('main', ['search_objects'], ['alice-token']) + BOB;
    expect(await server.reload(rotation)).toBe('rejected');
    expect(logged()).toContain("[[iam]] entry 1: member 1 is not a principal.");

    // An ID built from its own token. No rule names it, and a principal
    // without a grant is one the reload summary would name.
    const named = START + principal('bot-carol-token', 'carol-token');
    expect(await server.reload(named)).toBe('rejected');
    expect(logged()).toContain("[[principals]] entry 3: 'id' contains a bearer token.");

    expect(logged()).not.toMatch(/alice-token|rotated-in|carol-token/);
    expect(await toolNames(server, '2026-07-28', 'alice-token')).toEqual(['execute_sql', 'search_objects']);
    for (const token of ['rotated-in', 'carol-token']) {
      expect((await mcp(server, '2026-07-28', token, 'tools/list')).status).toBe(401);
    }
  });

  it.each(ERAS)('stops listing a revoked tool, and answers a call to it as an unknown tool (%s)', async (era) => {
    await reset();
    const logged = logsFromNow();
    const alice = principal('alice', 'alice-token');

    expect(await server.reload(MAIN + alice + grant('main', ['search_objects'], ['alice']) + BOB)).toBe('reloaded');

    expect(await toolNames(server, era, 'alice-token')).toEqual(['search_objects']);
    const revoked = await callTool(server, era, 'alice-token', 'execute_sql', { sql: 'SELECT 1' });
    const madeUp = await callTool(server, era, 'alice-token', 'no_such_tool', { sql: 'SELECT 1' });
    expect(revoked.message.error).toEqual({ code: -32602, message: 'Tool execute_sql not found' });
    expect(revoked.text).toBe(madeUp.text.replace('no_such_tool', 'execute_sql'));
    // The edit reconnected nothing, and says what it did change.
    expect(logged()).toContain('Access control: 2 principals, 0 groups, 2 grants\n');
  });

  it('serves a removed principal nothing, and the others as before', async () => {
    await reset();

    expect(await server.reload(MAIN + principal('alice', 'alice-token') + BOTH_TOOLS)).toBe('reloaded');

    const removed = await mcp(server, '2026-07-28', 'bob-token', 'tools/list');
    expect(removed.status).toBe(401);
    expect(removed.message).toEqual(INVALID_TOKEN);
    expect(await toolNames(server, '2026-07-28', 'alice-token')).toEqual(['execute_sql', 'search_objects']);
  });

  // A file saved without its principals must not open the server to everyone.
  // Authentication then stays on for the life of the process, which the cases
  // around this one do not mind: reset() writes the principals back.
  it('refuses every request once the file has no principal left, and after the next edit too', async () => {
    await reset();
    const logged = logsFromNow();
    const everyRoute = async (): Promise<number[]> => {
      const statuses: number[] = [];
      const presented: Array<Record<string, string>> = [
        {},
        { Authorization: 'Bearer alice-token' },
        { Authorization: 'Bearer ' },
      ];
      for (const headers of presented) {
        for (const [, request] of ROUTES) {
          statuses.push((await request(server.baseUrl, headers)).status);
        }
        statuses.push((await fetch(`${server.baseUrl}/api/requests`, { headers })).status);
      }
      return statuses;
    };

    expect(await server.reload(MAIN)).toBe('reloaded');

    expect(await everyRoute()).toEqual(Array(12).fill(401));
    expect(logged()).toContain(
      'Access control: the configuration has no principal left. HTTP authentication stays on until DBHub is restarted.\n'
    );

    // An edit that has nothing to do with access does not turn it back off.
    expect(await server.reload(`${MAIN}[[tools]]\nname = "search_objects"\nsource = "main"\n`)).toBe('reloaded');
    expect(await everyRoute()).toEqual(Array(12).fill(401));
    expect((await fetch(`${server.baseUrl}/healthz`)).status).toBe(200);

    // Writing a principal back is all it takes to be served again.
    expect(await server.reload(MAIN + principal('alice', 'alice-token-2') + BOTH_TOOLS)).toBe('reloaded');
    expect(await toolNames(server, '2025-11-25', 'alice-token-2')).toEqual(['execute_sql', 'search_objects']);
    expect((await mcp(server, '2025-11-25', undefined, 'tools/list')).status).toBe(401);
  });
});
