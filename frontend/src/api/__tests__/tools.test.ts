import { afterEach, expect, it, vi } from 'vitest';
import { executeTool } from '../tools';

afterEach(() => vi.unstubAllGlobals());

it.each([
  ['execute_sql', { statements: [{ rows: [{ n: 1 }], count: 1 }] }, ['n'], [[1]]],
  ['custom', { statements: [{ rows: [{ n: 2 }], count: 1 }] }, ['n'], [[2]]],
  ['search_objects', { results: [{ name: 'users' }] }, ['name'], [['users']]],
  ['explain_sql', { rows: [{ plan: 'SCAN users' }], count: 1 }, ['plan'], [['SCAN users']]],
  ['health_check', { connections: { total: 5 } }, ['connections'], [[{ total: 5 }]]],
] as const)('renders %s results in the Workbench', async (kind, data, columns, rows) => {
  const text = JSON.stringify({ success: true, data });
  vi.stubGlobal('fetch', async () => Response.json({ result: { content: [{ text }] } }));
  const result = await executeTool({ name: `${kind}_app`, kind }, {});
  expect(result).toMatchObject([{ columns, rows, rowCount: 1 }]);
});

const sql = { name: 'execute_sql', kind: 'execute_sql' } as const;

function result(data: unknown) {
  return { result: { content: [{ text: JSON.stringify({ success: true, data }) }] } };
}

function eventStream(body: string) {
  return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
}

it.each(['JSON', 'SSE'])('keeps statement order, SQL, affected row counts and truncation in %s', async framing => {
  const body = result({ statements: [
    { sql: 'UPDATE t SET v = 1', rows: [], count: 3 },
    { sql: 'SELECT v FROM t', rows: [{ v: 1 }], count: 1, truncated: true },
  ] });
  vi.stubGlobal('fetch', async () => framing === 'JSON'
    ? Response.json(body)
    : eventStream(`event: message\r\ndata: ${JSON.stringify(body)}\r\n\r\n`));
  expect(await executeTool(sql, {})).toMatchObject([
    { sql: 'UPDATE t SET v = 1', columns: [], rows: [], rowCount: 3 },
    { sql: 'SELECT v FROM t', columns: ['v'], rows: [[1]], rowCount: 1, truncated: true },
  ]);
});

it('keeps sparse search columns in first-seen order and preserves the sampling note', async () => {
  const body = result({
    results: [{ name: 'first', count: 0 }, { name: 'second', sampled: false, comment: '' }],
    truncated: true,
    note: 'Sampled',
  });
  vi.stubGlobal('fetch', async () => Response.json(body));
  expect(await executeTool({ name: 'search_objects', kind: 'search_objects' }, {})).toMatchObject([{
    columns: ['name', 'count', 'sampled', 'comment'],
    rows: [['first', 0, null, null], ['second', null, false, '']],
    rowCount: 2, truncated: true, note: 'Sampled',
  }]);
});

it.each([null, {}, { statements: [] }])('returns one empty result for %j', async data => {
  vi.stubGlobal('fetch', async () => Response.json(result(data)));
  expect(await executeTool(sql, {})).toStrictEqual([{ columns: [], rows: [], rowCount: 0 }]);
});

it.each([
  [() => new Response('private body'), 500, 'Invalid JSON in MCP response'],
  [() => eventStream('data: private body\n\n'), 500, 'Invalid JSON in MCP response'],
  [() => Response.json({ result: { content: [{ text: 'private result' }] } }), 500, 'Invalid JSON in MCP response'],
  [() => Response.json(null), 500, 'Invalid response format'],
  [() => Response.json({ result: { content: [{ text: 'null' }] } }), 500, 'Invalid response format'],
  [() => new Response('offline', { status: 503 }), 503, 'HTTP error: 503'],
  [() => eventStream(': heartbeat\n'), 500, 'No data event in SSE response'],
  [() => Response.json({ error: { code: -32601, message: 'Unknown tool' } }), -32601, 'Unknown tool'],
  [() => Response.json({ result: { content: [] } }), 500, 'Invalid response format'],
  [() => Response.json({ result: { content: [{ text: '{"success":false,"error":"Denied"}' }] } }), 500, 'Denied'],
  [() => Response.json({ result: { content: [{ text: '{"success":false}' }] } }), 500, 'Tool execution failed'],
] as const)('reports an API error for %s with code %i and message %s', async (response, status, message) => {
  vi.stubGlobal('fetch', response);
  await expect(executeTool(sql, {})).rejects.toMatchObject({ name: 'ApiError', status, message });
});

it.each([
  { error: { code: '500', message: 'private' } },
  { error: { code: -32601, message: {} } },
  { result: { content: { 0: { text: '{"success":true}' } } } },
  { result: { content: [null] } },
  { result: { content: [{ text: 1 }] } },
  { result: { content: [{ text: '{}' }] } },
  { result: { content: [{ text: '{"success":"false"}' }] } },
  { result: { content: [{ text: '{"success":1}' }] } },
  { result: { content: [{ text: '{"success":false,"error":{}}' }] } },
])('rejects a malformed MCP reply %j', async body => {
  vi.stubGlobal('fetch', async () => Response.json(body));
  await expect(executeTool(sql, {})).rejects.toMatchObject({
    name: 'ApiError', status: 500, message: 'Invalid response format',
  });
});

it('leaves missing cells null even for column names inherited from Object', async () => {
  const rows: Record<string, unknown>[] = [{ id: 1 }, { id: 2, constructor: 'x', toString: 5, ['__proto__']: false }];
  vi.stubGlobal('fetch', async () => Response.json(result({ statements: [{ rows, count: 2 }] })));
  expect((await executeTool(sql, {}))[0].rows).toEqual([[1, null, null, null], [2, 'x', 5, false]]);
});

it.each([
  false, [], { statements: {} }, { statements: [null] }, { statements: [{ count: 1 }] },
  { statements: [{ rows: [null], count: 1 }] }, { statements: [{ rows: [[]], count: 1 }] },
  { statements: [{ rows: [], count: '1' }] }, { statements: [{ rows: [], count: 0, sql: {} }] },
  { rows: {} }, { rows: null }, { results: ['private'] }, { results: [], note: {} },
])('reports malformed result data %j without echoing the payload', async data => {
  vi.stubGlobal('fetch', async () => Response.json(result(data)));
  await expect(executeTool(sql, {})).rejects.toMatchObject({
    name: 'ApiError', status: 500, message: 'Invalid response format',
  });
});
