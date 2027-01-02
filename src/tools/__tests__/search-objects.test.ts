import { beforeEach, describe, expect, it, vi, type Mocked } from 'vitest';
import { requestStore } from '../../requests/index.js';
import type { Connector, TableColumn, TableIndex } from '../../connectors/interface.js';
import { createSearchDatabaseObjectsToolHandler, searchDatabaseObjectsInputSchema, type SearchInput } from '../search-objects.js';
import { bindTool, createMockConnector, parseToolResponse } from './helpers.js';

const id: TableColumn = {
  column_name: 'id', data_type: 'INTEGER', is_nullable: 'NO', column_default: null, description: null,
};
const email: TableColumn = {
  column_name: 'email', data_type: 'TEXT', is_nullable: 'YES', column_default: null, description: 'User email',
};
const primary: TableIndex = { index_name: 'users_pkey', column_names: ['id'], is_unique: true, is_primary: true };
const covering: TableIndex = {
  index_name: 'users_email_idx', column_names: ['email'], included_columns: ['id'], is_unique: true, is_primary: false,
};
const columns = [
  { name: 'id', type: 'INTEGER', nullable: false, default: null },
  { name: 'email', type: 'TEXT', nullable: true, default: null, description: 'User email' },
];
const indexes = [
  { name: 'users_pkey', columns: ['id'], unique: true, primary: true },
  { name: 'users_email_idx', columns: ['email'], included_columns: ['id'], unique: true, primary: false },
];

function handlerFor(connector: Connector, source = 'default') {
  return createSearchDatabaseObjectsToolHandler(bindTool(connector, { name: 'search_objects', source }));
}

describe('search_objects', () => {
  let db: Mocked<Connector>;

  beforeEach(() => {
    db = vi.mocked(createMockConnector('sqlite'));
    db.getSchemas.mockResolvedValue(['public']);
    db.getTables.mockResolvedValue(['users', 'orders']);
    db.getViews.mockResolvedValue(['active_users']);
    db.getTableSchema.mockImplementation(async (table) =>
      table === 'users' ? [id, email] : [id, { ...id, column_name: 'user_id' }]
    );
    db.getTableIndexes.mockImplementation(async (table) =>
      table === 'users' ? [primary, covering] : [{ ...primary, index_name: 'orders_pkey' }]
    );
    db.getStoredProcedures.mockResolvedValue(['get_user', 'get_users_by_email', 'delete_user']);
  });

  async function search(args: SearchInput) {
    const response = await handlerFor(db)(args, null);
    const payload = parseToolResponse(response);
    expect(payload.success, payload.error).toBe(true);
    return payload.data;
  }

  it('records the exposed name, filters and effective limit for each search', async () => {
    const binding = bindTool(db, { name: 'search_objects', source: 'default' }, { name: 'search_objects_app' });
    const run = createSearchDatabaseObjectsToolHandler(binding);
    const trace = vi.spyOn(requestStore, 'add');
    try {
      for (const limit of [1, 50, undefined]) {
        await run({ object_type: 'column', schema: 'public', table: 'users', limit }, null);
      }
      expect(trace.mock.calls.map(([entry]) => entry.sql)).toEqual([1, 50, 100].map(limit =>
        `search_objects_app(object_type=column, pattern=%, detail_level=names, schema=public, table=users, limit=${limit})`
      ));
    } finally {
      trace.mockRestore();
    }
  });

  describe('schema selection', () => {
    it.each(searchDatabaseObjectsInputSchema.shape.object_type.options)(
      'scopes %s to the configured database unless the caller selects another',
      async (object_type) => {
        db.getSchemas.mockResolvedValue(['public', 'private']);
        db.getDefaultSchema = vi.fn().mockResolvedValue('public');
        const scope = (row: { name: string; schema?: string }) => object_type === 'schema' ? row.name : row.schema;

        const implicit = await search({ object_type });
        expect(new Set(implicit.results.map(scope))).toEqual(new Set(['public']));
        expect(db.getSchemas).not.toHaveBeenCalled();

        const explicit = await search({ object_type, schema: 'private' });
        expect(new Set(explicit.results.map(scope))).toEqual(new Set(['private']));
        expect(db.getDefaultSchema).toHaveBeenCalledTimes(1);
      }
    );

    it('counts tables only for the requested schema, returning zero if inaccessible', async () => {
      db.getSchemas.mockResolvedValue(['public', 'private']);
      db.getTables.mockRejectedValue(new Error('denied'));
      const data = await search({ object_type: 'schema', schema: 'private', detail_level: 'summary' });
      expect(data.results).toEqual([{ name: 'private', table_count: 0 }]);
      expect(db.getTables.mock.calls).toEqual([['private']]);
    });

    it('lists all schemas in order when there is no default, filtering before counting tables', async () => {
      db.getDefaultSchema = vi.fn().mockResolvedValue(null);
      db.getSchemas.mockResolvedValue(['public', 'other', 'private']);
      const data = await search({ object_type: 'schema', pattern: 'p%', detail_level: 'summary' });
      expect(data.results).toEqual([{ name: 'public', table_count: 2 }, { name: 'private', table_count: 2 }]);
      expect(db.getTables).not.toHaveBeenCalledWith('other');
    });

    it.each([['table', 'getTables'], ['view', 'getViews']] as const)(
      'matches %s names across schemas and skips inaccessible ones',
      async (object_type, list) => {
        db.getSchemas.mockResolvedValue(['public', 'denied', 'private']);
        db[list].mockResolvedValueOnce(['users', 'active_users']).mockRejectedValueOnce(new Error('denied'))
          .mockResolvedValueOnce(['user_profiles']);
        const data = await search({ object_type, pattern: 'user%' });
        expect(data.results).toEqual([{ name: 'users', schema: 'public' }, { name: 'user_profiles', schema: 'private' }]);
        expect(db.getTableSchema).not.toHaveBeenCalled();
      }
    );
  });

  describe('input schema', () => {
    it('requires an object type and defaults the optional search fields', () => {
      expect(searchDatabaseObjectsInputSchema.safeParse({}).success).toBe(false);
      expect(searchDatabaseObjectsInputSchema.parse({ object_type: 'index' })).toEqual({
        object_type: 'index', pattern: '%', detail_level: 'names', limit: 100,
      });
    });

    it.each([
      [0, false], [1, true], [1000, true], [1001, false], [1.5, false],
    ] as const)('checks the limit %s', (limit, valid) => {
      expect(searchDatabaseObjectsInputSchema.safeParse({ object_type: 'table', limit }).success).toBe(valid);
    });
  });

  describe('limits', () => {
    it.each([[2, true], [3, false]] as const)('reports truncation at limit %i only if another match exists', async (limit, truncated) => {
      db.getSchemas.mockResolvedValue(['public', 'other', 'private', 'prod']);
      const data = await search({ object_type: 'schema', pattern: 'p%', limit });
      expect(data).toMatchObject({ count: limit, truncated });
      expect(data.results).toEqual([{ name: 'public' }, { name: 'private' }, { name: 'prod' }].slice(0, limit));
    });

    it.each(['table', 'column', 'index'] as const)('stops the %s search after one extra match across schemas', async (object_type) => {
      db.getSchemas.mockResolvedValue(['a', 'b', 'c', 'd']);
      db.getTables.mockResolvedValue(['users']);
      db.getViews.mockResolvedValue([]);
      const pattern = { table: 'users', column: 'id', index: '%pkey' }[object_type];
      const data = await search({ object_type, pattern, limit: 2 });
      expect(data).toMatchObject({ count: 2, truncated: true, results: [{ schema: 'a' }, { schema: 'b' }] });
      expect(db.getTables.mock.calls).toEqual([['a'], ['b'], ['c']]);
    });

    it('counts tables only when a schema is listed with details', async () => {
      await search({ object_type: 'schema' });
      await search({ object_type: 'schema', pattern: 'missing', detail_level: 'summary' });
      expect(db.getTables).not.toHaveBeenCalled();
      const data = await search({ object_type: 'schema', detail_level: 'summary' });
      expect(data.results).toEqual([{ name: 'public', table_count: 2 }]);
      expect(db.getTables).toHaveBeenCalledExactlyOnceWith('public');
    });

    it('counts tables only for schemas on the page', async () => {
      db.getSchemas.mockResolvedValue(['public', 'private']);
      const data = await search({ object_type: 'schema', detail_level: 'summary', limit: 1 });
      expect(data).toMatchObject({ truncated: true, results: [{ name: 'public', table_count: 2 }] });
      expect(db.getTables.mock.calls).toEqual([['public']]);
    });

    it('does not sample Redis fields for a namespace beyond the limit', async () => {
      db = vi.mocked(createMockConnector('redis'));
      db.getSchemas.mockResolvedValue(['0']);
      db.getTables.mockResolvedValue(['cache', 'users']);
      db.getTableIndexes.mockResolvedValue([]);
      db.getTableSchema.mockResolvedValueOnce([]).mockRejectedValue(new Error('HSCAN denied'));
      const data = await search({ object_type: 'table', detail_level: 'full', limit: 1 });
      expect(data).toMatchObject({ truncated: true, results: [{ name: 'cache', columns: [] }] });
      expect(db.getTableSchema.mock.calls).toEqual([['cache', '0']]);
    });

    it('does not fetch routine details for the extra match in the next schema', async () => {
      db.getSchemas.mockResolvedValue(['a', 'b']);
      db.getStoredProcedures.mockResolvedValue(['get_user']);
      db.getStoredProcedureDetail.mockResolvedValue({
        procedure_name: 'get_user', procedure_type: 'function', language: 'sql', parameter_list: '',
      });
      const data = await search({ object_type: 'function', detail_level: 'summary', limit: 1 });
      expect(data).toMatchObject({ truncated: true, results: [{ schema: 'a', name: 'get_user' }] });
      expect(db.getStoredProcedureDetail.mock.calls).toEqual([['get_user', 'a', 'function']]);
    });

    it('stops before reading later tables once the page and probe are filled', async () => {
      const data = await search({ object_type: 'column', limit: 1 });
      expect(data).toMatchObject({ count: 1, truncated: true, results: [{ name: 'id', table: 'users' }] });
      expect(db.getTableSchema.mock.calls).toEqual([['users', 'public']]);
    });
  });

  describe('table and view details', () => {
    it.each(['table', 'view'] as const)('filters and pages bulk %s summaries', async object_type => {
      db.getRelationSummaries = vi.fn().mockResolvedValue(['a', 'sales', 'stock'].map(name => ({ name, column_count: 2 })));
      db.executeSQL.mockResolvedValue({ resultSets: [{ rows: [{ count: 7 }], rowCount: 1 }] });
      const data = await search({ object_type, detail_level: 'summary', pattern: 's%', limit: 1 });
      expect(data.results).toEqual([{
        name: 'sales', schema: 'public', column_count: 2, ...(object_type === 'table' ? { row_count: 7 } : {}),
      }]);
      expect(db.executeSQL).toHaveBeenCalledTimes(object_type === 'table' ? 1 : 0);
      expect(data.truncated).toBe(true);
      expect(db.getRelationSummaries).toHaveBeenCalledExactlyOnceWith('public', object_type);
      expect(db.getTables).not.toHaveBeenCalled();
      expect(db.getViews).not.toHaveBeenCalled();
      expect(db.getTableSchema).not.toHaveBeenCalled();
    });

    it('keeps unknown and zero estimates without counting rows', async () => {
      db.getRelationSummaries = vi.fn().mockResolvedValue([
        { name: 'unknown', column_count: 1, row_count: null },
        { name: 'empty', column_count: 1, row_count: 0 },
      ]);
      const data = await search({ object_type: 'table', detail_level: 'summary' });
      expect(data.results).toMatchObject([{ row_count: null }, { row_count: 0 }]);
      expect(db.executeSQL).not.toHaveBeenCalled();
    });

    it.each(['names', 'summary', 'full'] as const)('only tries bulk relation reads for summaries (%s)', async detail_level => {
      db.getRelationSummaries = vi.fn().mockRejectedValue(new Error('denied'));
      const data = await search({ object_type: 'view', detail_level });
      expect(data.results[0]).toMatchObject({ name: 'active_users' });
      expect(db.getRelationSummaries).toHaveBeenCalledTimes(detail_level === 'summary' ? 1 : 0);
      expect(db.getViews).toHaveBeenCalledOnce();
      expect(db.getTableSchema).toHaveBeenCalledTimes(detail_level === 'names' ? 0 : 1);
    });

    it.each([
      ['table', 'users', 'summary'], ['table', 'users', 'full'],
      ['view', 'active_users', 'summary'], ['view', 'active_users', 'full'],
    ] as const)('returns %s %s at %s level', async (object_type, name, detail_level) => {
      db.getTableSchema.mockResolvedValue([id, email]);
      db.getTableComment = vi.fn().mockResolvedValue('Application users');
      db.executeSQL.mockResolvedValue({ resultSets: [{ rows: [{ count: 50 }], rowCount: 1 }] });
      const data = await search({ object_type, pattern: name, detail_level });
      const table = object_type === 'table';
      expect(data.results).toEqual([{
        name, schema: 'public', column_count: 2, comment: 'Application users',
        ...(table ? { row_count: 50 } : {}),
        ...(detail_level === 'full' ? { columns, indexes: table ? indexes : [] } : {}),
      }]);
      if (table) {
        expect(db.executeSQL).toHaveBeenCalledWith(expect.stringContaining('COUNT(*)'), { maxRows: 1, readonly: true });
      } else {
        expect(db.executeSQL).not.toHaveBeenCalled();
      }
      expect(db.getTableIndexes).toHaveBeenCalledTimes(table && detail_level === 'full' ? 1 : 0);
    });

    it('keeps readable fields when the comment lookup fails', async () => {
      db.getTableComment = vi.fn().mockRejectedValue(new Error('access denied'));
      db.getTableRowCount = vi.fn().mockResolvedValue(12);
      const data = await search({ object_type: 'table', detail_level: 'full', limit: 1 });
      expect(data.results).toEqual([{ name: 'users', schema: 'public', column_count: 2, row_count: 12, columns, indexes }]);
    });

    it.each([42, null])('keeps the native row estimate %s without falling back to COUNT(*)', async (row_count) => {
      db.getTableRowCount = vi.fn().mockResolvedValue(row_count);
      db.getTableComment = vi.fn().mockResolvedValue(null);
      const data = await search({ object_type: 'table', pattern: 'users', detail_level: 'summary' });
      expect(data.results).toEqual([{ name: 'users', schema: 'public', column_count: 2, row_count }]);
      expect(db.getTableRowCount).toHaveBeenCalledWith('users', 'public');
      expect(db.executeSQL).not.toHaveBeenCalled();
    });

    it.each(['table', 'view'] as const)('keeps an unreadable %s in the results', async (object_type) => {
      db.getTableSchema.mockRejectedValue(new Error('denied'));
      const args = { object_type, pattern: object_type === 'table' ? 'users' : 'active_users' };
      const summary = await search({ ...args, detail_level: 'summary' });
      const full = await search({ ...args, detail_level: 'full' });
      expect(summary.results).toEqual([{
        name: args.pattern, schema: 'public', column_count: null, ...(object_type === 'table' ? { row_count: null } : {}),
      }]);
      expect(full.results).toEqual([{ name: args.pattern, schema: 'public', error: 'Unable to fetch full details: denied' }]);
    });
  });

  describe('columns and indexes', () => {
    it('searches MongoDB collections before views, leaving out system collections', async () => {
      const { MongoDBConnector } = await import('../../connectors/mongodb/index.js');
      const mongo = new MongoDBConnector();
      const listCollections = vi.fn(() => ({ toArray: async () => [
        { name: 'active', type: 'view' }, { name: 'users' }, { name: 'system.views' },
        { name: 'events', type: 'timeseries' },
      ] }));
      Object.assign(mongo, { defaultDatabase: 'shop', client: { db: () => ({ listCollections }) } });
      vi.spyOn(mongo, 'getTableSchema').mockResolvedValue([id]);
      const run = handlerFor(mongo);
      const { data } = parseToolResponse(await run({ object_type: 'column' }, null));
      expect(data.results).toEqual(['events', 'users', 'active'].map(table => ({ name: 'id', table, schema: 'shop' })));
    });

    it('searches table columns before view columns', async () => {
      const data = await search({ object_type: 'column', pattern: '%id' });
      expect(data.results).toEqual([
        { name: 'id', table: 'users', schema: 'public' },
        { name: 'id', table: 'orders', schema: 'public' },
        { name: 'user_id', table: 'orders', schema: 'public' },
        { name: 'id', table: 'active_users', schema: 'public' },
        { name: 'user_id', table: 'active_users', schema: 'public' },
      ]);
    });

    it('still lists matching columns when view discovery and one table fail', async () => {
      db.getViews.mockRejectedValue(new Error('unsupported'));
      db.getTableSchema.mockRejectedValueOnce(new Error('denied'));
      const data = await search({ object_type: 'column', pattern: 'user\\_id' });
      expect(data.results).toEqual([{ name: 'user_id', table: 'orders', schema: 'public' }]);
    });

    it('reads column names for every relation at once, in table then view order', async () => {
      const z = { ...id, column_name: 'z' };
      db.getColumns = vi.fn().mockResolvedValue(new Map([['active_users', [id]], ['users', [z, id]]]));
      const data = await search({ object_type: 'column' });
      expect(data.results).toEqual([
        { name: 'z', table: 'users', schema: 'public' },
        { name: 'id', table: 'users', schema: 'public' },
        { name: 'id', table: 'active_users', schema: 'public' },
      ]);
      expect(db.getColumns).toHaveBeenCalledExactlyOnceWith('public', ['users', 'orders', 'active_users']);
      expect(db.getTableSchema).not.toHaveBeenCalled();
    });

    it('batches names in discovery order and stops after the truncation probe', async () => {
      const tables = Array.from({ length: 201 }, (_, i) => 't' + i);
      db.getTables.mockResolvedValue(tables);
      db.getIndexNames = vi.fn().mockResolvedValueOnce(new Map([['t1', ['idx_b']], ['t0', ['skip', 'idx_a']]]))
        .mockResolvedValueOnce(new Map([['t100', ['idx_c']]]));
      const data = await search({ object_type: 'index', pattern: 'idx%', limit: 2 });
      expect(data.results.map((row: { name: string }) => row.name)).toEqual(['idx_a', 'idx_b']);
      expect(data.truncated).toBe(true);
      expect(vi.mocked(db.getIndexNames).mock.calls).toEqual([['public', tables.slice(0, 100)], ['public', tables.slice(100, 200)]]);
      expect(db.getTableIndexes).not.toHaveBeenCalled();
    });

    it('falls back per table after a failed batch and skips batching for details', async () => {
      db.getIndexNames = vi.fn().mockRejectedValue(new Error('denied'));
      db.getTableIndexes.mockRejectedValueOnce(new Error('denied'));
      const data = await search({ object_type: 'index' });
      expect(data.results).toEqual([{ name: 'orders_pkey', table: 'orders', schema: 'public' }]);
      await search({ object_type: 'index', detail_level: 'summary' });
      expect(db.getIndexNames).toHaveBeenCalledOnce();
    });

    it('searches indexes across tables only', async () => {
      const data = await search({ object_type: 'index', pattern: '%pkey' });
      expect(data.results).toEqual([
        { name: 'users_pkey', table: 'users', schema: 'public' },
        { name: 'orders_pkey', table: 'orders', schema: 'public' },
      ]);
      expect(db.getViews).not.toHaveBeenCalled();
    });

    it.each([
      ['column', 'getTableSchema', columns], ['index', 'getTableIndexes', indexes],
    ] as const)('reads %s details directly from a named table', async (object_type, read, details) => {
      const filter = { schema: 'public', table: 'users' };
      for (const detail_level of ['names', 'summary', 'full'] as const) {
        const data = await search({ object_type, ...filter, detail_level });
        expect(data.results).toEqual(details.map((item) => ({
          ...filter, ...(detail_level === 'names' ? { name: item.name } : item),
        })));
      }
      expect(db[read].mock.calls).toEqual(Array(3).fill(['users', 'public']));
      expect(db.getTables).not.toHaveBeenCalled();
      expect(db.getViews).not.toHaveBeenCalled();
    });
  });

  describe('batched column details', () => {
    const orderColumns = [id, { ...id, column_name: 'user_id' }];
    const known: Record<string, TableColumn[]> = { users: [id, email], orders: orderColumns, active_users: orderColumns };

    // Answers like a catalog: a relation it does not know is left out of the map.
    function readColumns() {
      const getColumns = vi.fn(async (_schema: string, relations: readonly string[]) =>
        new Map(relations.filter(name => name in known).map(name => [name, known[name]])));
      db.getColumns = getColumns;
      return getColumns;
    }

    it.each([
      { object_type: 'column', detail_level: 'summary' },
      { object_type: 'column', detail_level: 'full', pattern: '%id' },
      { object_type: 'column', detail_level: 'summary', schema: 'public', table: 'orders' },
      { object_type: 'column', detail_level: 'summary', pattern: 'missing' },
      { object_type: 'table', detail_level: 'full' },
      { object_type: 'view', detail_level: 'full' },
      { object_type: 'table', detail_level: 'full', limit: 1 },
    ] as const)('answers $object_type $detail_level as single reads do: %o', async args => {
      const single = await search(args);
      readColumns();
      db.getTableSchema.mockClear();
      expect(await search(args)).toEqual(single);
      expect(db.getTableSchema).not.toHaveBeenCalled();
    });

    it('reads the first relation alone, then 10, then groups of 100', async () => {
      const tables = Array.from({ length: 212 }, (_, i) => 't' + i);
      db.getTables.mockResolvedValue(tables);
      db.getViews.mockResolvedValue([]);
      const getColumns = readColumns();
      known.t150 = [email];
      try {
        const data = await search({ object_type: 'column', detail_level: 'summary', pattern: 'email' });
        expect(data.results).toEqual([{ ...columns[1], table: 't150', schema: 'public' }]);
      } finally {
        delete known.t150;
      }
      expect(getColumns.mock.calls.map(([, relations]) => relations)).toEqual([
        ['t0'], tables.slice(1, 11), tables.slice(11, 111), tables.slice(111, 211), ['t211'],
      ]);
    });

    it('reads only the first relation when it fills the page and the probe', async () => {
      const getColumns = readColumns();
      const data = await search({ object_type: 'column', detail_level: 'summary', limit: 1 });
      expect(data).toMatchObject({ count: 1, truncated: true, results: [{ name: 'id', table: 'users' }] });
      expect(getColumns.mock.calls).toEqual([['public', ['users']]]);
    });

    it('leaves index searches and table summaries to their own reads', async () => {
      const getColumns = readColumns();
      await search({ object_type: 'index', detail_level: 'full' });
      await search({ object_type: 'table', detail_level: 'summary' });
      expect(getColumns).not.toHaveBeenCalled();
    });

    it('reads a failed group one relation at a time and skips the one that still fails', async () => {
      readColumns().mockRejectedValueOnce(new Error('denied')).mockRejectedValueOnce(new Error('denied'));
      db.getTableSchema.mockImplementation(async table => {
        if (table === 'orders') throw new Error('denied');
        return known[table];
      });
      const data = await search({ object_type: 'column', detail_level: 'summary', pattern: '%id' });
      expect(data.results.map((row: { name: string; table: string }) => [row.table, row.name])).toEqual([
        ['users', 'id'], ['active_users', 'id'], ['active_users', 'user_id'],
      ]);
      expect(db.getTableSchema.mock.calls.map(([table]) => table)).toEqual(['users', 'orders', 'active_users']);
    });

    it('reads the columns of a full page in one call, without the probe', async () => {
      const getColumns = readColumns();
      const data = await search({ object_type: 'table', detail_level: 'full', limit: 1 });
      expect(data).toMatchObject({ truncated: true, results: [{ name: 'users', columns }] });
      expect(getColumns.mock.calls).toEqual([['public', ['users']]]);

      getColumns.mockClear();
      await search({ object_type: 'table', detail_level: 'full' });
      expect(getColumns.mock.calls).toEqual([['public', ['users', 'orders']]]);
    });

    it('reports a relation with no visible columns as having none', async () => {
      readColumns();
      db.getTables.mockResolvedValue(['users', 'hidden']);
      const data = await search({ object_type: 'table', detail_level: 'full', pattern: 'hidden' });
      expect(data.results).toMatchObject([{ name: 'hidden', schema: 'public', column_count: 0, columns: [] }]);
      expect(db.getTableSchema).not.toHaveBeenCalled();
    });

    it('falls back to each result when the page read fails, reporting what its own read says', async () => {
      readColumns().mockRejectedValue(new Error('batch denied'));
      db.getTableSchema.mockImplementation(async table => {
        if (table === 'orders') throw new Error('denied');
        return known[table];
      });
      const data = await search({ object_type: 'table', detail_level: 'full' });
      expect(data.results).toMatchObject([
        { name: 'users', columns },
        { name: 'orders', error: 'Unable to fetch full details: denied' },
      ]);
    });
  });

  describe('routines', () => {
    it('filters and paginates catalog summaries without fetching details', async () => {
      db.getRoutineSummaries = vi.fn().mockResolvedValue(['a', 'get_one', 'get_two'].map(name => ({
        name, type: 'function', language: 'sql', return_type: 'int',
      })));
      const data = await search({ object_type: 'function', detail_level: 'summary', pattern: 'get%', limit: 1 });
      expect(data.truncated).toBe(true);
      expect(data.results).toEqual([{ schema: 'public', name: 'get_one', type: 'function', language: 'sql', return_type: 'int' }]);
      expect(db.getRoutineSummaries).toHaveBeenCalledExactlyOnceWith('public', 'function');
      expect(db.getStoredProcedures).not.toHaveBeenCalled();
      expect(db.getStoredProcedureDetail).not.toHaveBeenCalled();
    });

    it.each(['procedure', 'function'] as const)('filters by %s and pattern without fetching details', async (object_type) => {
      const data = await search({ object_type, pattern: 'get%' });
      expect(data.results).toEqual([{ name: 'get_user', schema: 'public' }, { name: 'get_users_by_email', schema: 'public' }]);
      expect(db.getStoredProcedures).toHaveBeenCalledWith('public', object_type);
      expect(db.getStoredProcedureDetail).not.toHaveBeenCalled();
    });

    it.each(['summary', 'full'] as const)('returns %s function details', async (detail_level) => {
      db.getRoutineSummaries = vi.fn().mockRejectedValue(new Error('denied'));
      db.getStoredProcedures.mockResolvedValue(['calc_total']);
      db.getStoredProcedureDetail.mockResolvedValue({
        procedure_name: 'calc_total', procedure_type: 'function', language: 'plpgsql',
        parameter_list: 'order_id INTEGER', return_type: 'NUMERIC', definition: 'BEGIN RETURN 42; END;',
      });
      const data = await search({ object_type: 'function', detail_level });
      expect(db.getRoutineSummaries).toHaveBeenCalledTimes(detail_level === 'summary' ? 1 : 0);
      expect(data.results).toEqual([{
        name: 'calc_total', schema: 'public', type: 'function', language: 'plpgsql', return_type: 'NUMERIC',
        ...(detail_level === 'full' ? { parameters: 'order_id INTEGER', definition: 'BEGIN RETURN 42; END;' } : {}),
      }]);
    });
  });

  describe('errors', () => {
    it.each(['schema', 'table', 'view', 'procedure', 'function'] as const)('rejects a table filter for %s', async (object_type) => {
      const binding = bindTool(db, { name: 'search_objects', source: 'default' });
      const response = await createSearchDatabaseObjectsToolHandler(binding)({ object_type, schema: 'public', table: 'users' }, null);
      expect(binding.manager.connect).not.toHaveBeenCalled();
      expect(parseToolResponse(response)).toMatchObject({
        code: 'INVALID_TABLE_FILTER', error: expect.stringContaining("only applies to object_type 'column' or 'index'"),
      });
    });

    it('requires a schema for a table filter', async () => {
      const binding = bindTool(db, { name: 'search_objects', source: 'default' });
      const response = await createSearchDatabaseObjectsToolHandler(binding)({ object_type: 'column', table: 'users' }, null);
      expect(binding.manager.connect).not.toHaveBeenCalled();
      expect(parseToolResponse(response)).toMatchObject({
        code: 'SCHEMA_REQUIRED', error: expect.stringContaining("'table' parameter requires 'schema'"),
      });
    });

    it('reports an unknown schema', async () => {
      const result = await handlerFor(db)({ object_type: 'table', schema: 'unknown' }, null);
      expect(parseToolResponse(result).code).toBe('SCHEMA_NOT_FOUND');
    });

    it('reports a failure to list schemas', async () => {
      db.getSchemas.mockRejectedValue(new Error('Connection failed'));
      const result = await handlerFor(db)({ object_type: 'schema' }, null);
      expect(parseToolResponse(result).code).toBe('SEARCH_ERROR');
    });

    it('reports a failed Redis sample for tables but still lists no indexes', async () => {
      const redis = createMockConnector('redis', 'default', {
        getSchemas: vi.fn().mockResolvedValue(['0']),
        getTables: vi.fn().mockRejectedValue(new Error('SCAN denied')),
      });
      const run = handlerFor(redis);
      const tables = parseToolResponse(await run({ object_type: 'table' }, null));
      const indexes = parseToolResponse(await run({ object_type: 'index' }, null));
      expect(tables).toMatchObject({ success: false, error: expect.stringContaining('SCAN denied') });
      expect(indexes).toMatchObject({ success: true, data: { results: [] } });
      await run({ object_type: 'index', schema: '0', table: 'users' }, null);
      expect(redis.getTables).toHaveBeenCalledTimes(1);
      expect(redis.getTableIndexes).not.toHaveBeenCalled();
      const unknown = await run({ object_type: 'index', schema: 'unknown' }, null);
      expect(parseToolResponse(unknown).code).toBe('SCHEMA_NOT_FOUND');
    });

    // A fallback is for a read the server refused. A source that is gone
    // answers nothing, and a search that went on without it came back
    // successful and short, or empty.
    describe('a source that stops answering during the search', () => {
      const gone = () => Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      const fails = () => vi.fn().mockRejectedValue(gone());

      it.each<[string, SearchInput, (connector: Mocked<Connector>) => void]>([
        ['listing the tables of a schema', { object_type: 'table' }, (c) => c.getTables.mockRejectedValue(gone())],
        ['listing the views of a schema', { object_type: 'view' }, (c) => c.getViews.mockRejectedValue(gone())],
        ['listing the routines of a schema', { object_type: 'procedure' }, (c) => c.getStoredProcedures.mockRejectedValue(gone())],
        ['counting the tables of a schema', { object_type: 'schema', detail_level: 'summary' }, (c) => c.getTables.mockRejectedValue(gone())],
        ['listing views for a column search', { object_type: 'column' }, (c) => c.getViews.mockRejectedValue(gone())],
        ['reading the columns of a table', { object_type: 'column' }, (c) => c.getTableSchema.mockRejectedValue(gone())],
        ['reading the columns of a batch of tables', { object_type: 'column' }, (c) => { c.getColumns = fails(); }],
        ['reading the indexes of a table', { object_type: 'index', detail_level: 'summary' }, (c) => c.getTableIndexes.mockRejectedValue(gone())],
        ['reading the index names of a batch of tables', { object_type: 'index' }, (c) => { c.getIndexNames = fails(); }],
        ['reading relation summaries', { object_type: 'table', detail_level: 'summary' }, (c) => { c.getRelationSummaries = fails(); }],
        ['reading the details of a table', { object_type: 'table', detail_level: 'full' }, (c) => c.getTableSchema.mockRejectedValue(gone())],
        ['reading the columns of a page of tables', { object_type: 'table', detail_level: 'full' }, (c) => { c.getColumns = fails(); }],
        ['reading a table comment', { object_type: 'table', detail_level: 'summary' }, (c) => { c.getTableComment = fails(); }],
        ['counting the rows of a table', { object_type: 'table', detail_level: 'summary' }, (c) => { c.getTableRowCount = fails(); }],
        ['reading routine summaries', { object_type: 'procedure', detail_level: 'summary' }, (c) => { c.getRoutineSummaries = fails(); }],
        ['reading the details of a routine', { object_type: 'procedure', detail_level: 'summary' }, (c) => c.getStoredProcedureDetail.mockRejectedValue(gone())],
      ])('fails the search while %s', async (_name, args, fail) => {
        fail(db);

        const payload = parseToolResponse(await handlerFor(db)(args, null));

        expect(payload).toMatchObject({ success: false, code: 'SOURCE_UNREACHABLE', details: { source_id: 'default' } });
      });

      it('fails the search when a later connection is refused the login', async () => {
        const mysql = vi.mocked(createMockConnector('mysql'));
        mysql.getSchemas.mockResolvedValue(['app']);
        mysql.getTables.mockResolvedValue(['users']);
        mysql.getViews.mockRejectedValue(
          Object.assign(new Error("Access denied for user 'app'@'%'"), { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 })
        );

        const payload = parseToolResponse(await handlerFor(mysql)({ object_type: 'column' }, null));

        expect(payload).toMatchObject({ success: false, code: 'AUTH_FAILED' });
      });

      // Left unclassified, so that the caller is told what to set on the source.
      it("fails the search when a later connection is refused the server's public key", async () => {
        const mysql = vi.mocked(createMockConnector('mysql'));
        mysql.getSchemas.mockResolvedValue(['app']);
        mysql.getTables.mockResolvedValue(['users']);
        mysql.getViews.mockRejectedValue(
          Object.assign(new Error('Use TLS on this source, or set allowPublicKeyRetrieval=true'), {
            code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED',
          })
        );

        const payload = parseToolResponse(await handlerFor(mysql)({ object_type: 'column' }, null));

        expect(payload).toMatchObject({
          success: false,
          code: 'SEARCH_ERROR',
          error: expect.stringContaining('allowPublicKeyRetrieval=true'),
        });
      });

      // MongoDB answers a command on a database this user may not read with
      // an error that also stands for a failed login: Unauthorized, and on
      // Atlas AtlasError. That database is one to skip, as before.
      const mongoSearch = async (code: number) => {
        const mongo = vi.mocked(createMockConnector('mongodb'));
        mongo.getSchemas.mockResolvedValue(['shop', 'admin']);
        mongo.getTables.mockResolvedValueOnce(['orders']).mockRejectedValueOnce(
          Object.assign(new Error('refused'), { name: 'MongoServerError', code })
        );
        return parseToolResponse(await handlerFor(mongo)({ object_type: 'table' }, null));
      };

      it.each([
        ['Unauthorized', 13],
        ['AtlasError', 8000],
      ])('still skips a MongoDB database the user may not read (%s)', async (_codeName, code) => {
        expect(await mongoSearch(code)).toMatchObject({
          success: true,
          data: { results: [{ name: 'orders', schema: 'shop' }] },
        });
      });

      // AuthenticationFailed is only ever a login: a later connection of the
      // pool, after the credentials changed.
      it('fails the search when MongoDB refuses a later login', async () => {
        expect(await mongoSearch(18)).toMatchObject({ success: false, code: 'AUTH_FAILED' });
      });

      it('still falls back when the server refuses the read', async () => {
        db.getViews.mockRejectedValue(new Error('permission denied for view'));

        const data = await search({ object_type: 'column', pattern: 'email' });

        expect(data.results).toEqual([{ name: 'email', table: 'users', schema: 'public' }]);
      });
    });

    it('propagates a login failure during schema selection', async () => {
      const error = Object.assign(new Error('Login failed for user'), { code: 'ELOGIN' });
      const failing = createMockConnector('sqlserver', 'mssql', { getDefaultSchema: vi.fn().mockRejectedValue(error) });
      const response = await handlerFor(failing, 'mssql')({ object_type: 'table' }, null);
      expect(response.isError).toBe(true);
      expect(parseToolResponse(response)).toMatchObject({ code: 'AUTH_FAILED', details: { source_id: 'mssql' } });
    });
  });

  it.each([
    ['%', ['x\ny', 'x🚀y', 'x🚀🚀y']],
    ['x_y', ['x\ny', 'x🚀y']],
    ['x__y', ['x🚀🚀y']],
  ] as const)('matches line breaks and Unicode characters with %j', async (pattern, expected) => {
    db.getTables.mockResolvedValue(['x\ny', 'x🚀y', 'x🚀🚀y']);
    const data = await search({ object_type: 'table', pattern });
    expect(data.results.map((row: { name: string }) => row.name)).toEqual(expected);
  });

  it.each([
    ['t__t', ['test']], ['public', ['Public']], ['table[1]', ['table[1]']], ['table(prod)', ['table(prod)']],
    ['data.backup', ['data.backup']], ['test+logs', ['test+logs']], ['user*data', ['user*data']],
    ['order\\_%', ['order_items']], ['discount\\%%', ['discount%rates']], ['path\\\\dir', ['path\\dir']],
    ['path\\dir', ['path\\dir']], ['order_items', ['order_items', 'orderXitems']],
  ] as const)('matches LIKE pattern %j', async (pattern, expected) => {
    db.getTables.mockResolvedValue([
      'test', 'Public', 'table[1]', 'table(prod)', 'data.backup', 'test+logs', 'user*data',
      'order_items', 'orders', 'orderXitems', 'discount%rates', 'discounts', 'path\\dir',
    ]);
    const data = await search({ object_type: 'table', pattern });
    expect(data.results.map((row: { name: string }) => row.name)).toEqual(expected);
  });
});
