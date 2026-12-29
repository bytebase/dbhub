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
