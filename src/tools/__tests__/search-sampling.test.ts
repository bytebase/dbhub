import { expect, it, vi } from 'vitest';
import { builtinTools } from '../builtin-tools.js';
import { createSearchDatabaseObjectsToolHandler } from '../search-objects.js';
import { bindTool, createMockConnector, parseToolResponse } from './helpers.js';

it.each([
  ['sqlite', ''],
  ['mongodb', '. A schema is a database, a table is a collection and a column is a field path, ' +
    'inferred from a sample of up to 100 documents per collection (dotted paths, at most 4 levels)'],
  ['redis', '. A schema is the logical database, a table is a key namespace (keys of one shape, named like user:{id}) ' +
    'and a column is a hash field, all inferred from a sample of up to 10,000 keys. ' +
    'A namespace name is a label, not a SCAN pattern; its comment carries a key to read'],
] as const)('describes the search scope for %s', (dbType, suffix) => {
  const description = builtinTools.search_objects.describe({ dbType, target: 'shop', readonly: true });
  expect(description).toBe('Search and list database objects on shop' + suffix);
});

const documents = 'Fields are inferred from a sample of up to 100 documents per collection, so one that few documents hold may be missing.';
const namespaces = 'Namespaces are inferred from a sample of up to 10,000 keys, and a comment says whether its count is counted or estimated. ' +
  'A namespace name is a label, not a SCAN pattern: {id} stands for exactly one segment; read the example key as it is, unless its comment says it is bytes shown as hex. ' +
  'Fields are sampled from up to 100 hashes per namespace, so one may be missing.';

it.each([
  ['sqlite', 'column', 'full', undefined],
  ['mongodb', 'schema', 'summary', undefined],
  ['mongodb', 'column', 'names', documents],
  ['mongodb', 'table', 'names', undefined],
  ['mongodb', 'table', 'summary', documents],
  ['mongodb', 'view', 'full', documents],
  ['mongodb', 'index', 'full', undefined],
  ['redis', 'schema', 'summary', undefined],
  ['redis', 'column', 'full', namespaces],
  ['redis', 'table', 'names', namespaces],
  ['redis', 'view', 'full', undefined],
] as const)('reports sampling for %s %s at %s only when relevant', async (type, object_type, detail_level, expected) => {
  const connector = createMockConnector(type, 'shop', { getSchemas: vi.fn().mockResolvedValue([]) });
  const run = createSearchDatabaseObjectsToolHandler(bindTool(connector, { name: 'search_objects', source: 'shop' }));
  const { data } = parseToolResponse(await run({ object_type, detail_level }, null));
  expect(data.note).toBe(expected);
});
