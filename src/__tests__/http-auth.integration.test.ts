import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnHttpServer, type SpawnedHttpServer } from './spawn-http-server.js';

/**
 * Bearer token authentication over HTTP, end to end: which routes ask for a
 * token, what a refused request is told, and that every accepted token is let
 * through. The comparison itself is unit-tested in
 * src/utils/__tests__/auth-token.test.ts.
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
  expect(text).toContain(route === 'POST /mcp' ? '"execute_sql"' : '"main"');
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
