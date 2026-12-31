import { assert, describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import type { Connector, ConnectorConfig } from '../../interface.js';
import { ConnectorManager } from '../../manager.js';
import { liveToolHandler } from '../../../__fixtures__/helpers.js';
import { createToolSuccessResponse } from '../../../utils/response-formatter.js';
import { describeConnectStall, type ConnectStallConfig } from './connect-stall.js';

export interface DatabaseTestConfig {
  expectedSchemas: string[];
  expectedTables: string[];
  expectedTestSchemaTable?: string;
  testSchema?: string;
  supportsStoredProcedures?: boolean;
  expectedStoredProcedures?: string[];
  supportsComments?: boolean;
  /**
   * The statement that opens a user transaction inside a batch (`BEGIN
   * TRANSACTION`, `START TRANSACTION`). Enables the commit/rollback batch test.
   */
  beginTransaction?: string;
  /**
   * What the engine raises for a write under `options.readonly`. Omit for an
   * engine whose backstop rolls the write back without an error (SQL Server).
   */
  readonlyWriteError?: RegExp;
  /** What createValueFormatTests reads back on this engine. */
  valueFormat: ValueFormatConfig;
  /**
   * What createConnectStallTests needs to stall this engine's connect. `null`
   * for an embedded engine, which has no server to go quiet.
   */
  connectStall: ConnectStallConfig | null;
  /**
   * The session state createSessionStateTests tries on this engine: what a
   * statement of one call can change for the calls after it. Every engine
   * lists what it has, so that none is left unexamined.
   */
  sessionState: SessionStateCase[];
  /**
   * What createCatalogContractTests reads on this engine. Set for an engine
   * that has the batched catalog reads (getColumns, getColumnNames, getIndexNames).
   */
  catalog?: CatalogContractConfig;
}

/** The relations the catalog contract is checked on, as search_objects would name them. */
export interface CatalogContractConfig {
  schema: string;
  /** A table with at least one index. */
  table: string;
  /** A view with visible columns. */
  view: string;
  /**
   * One relation the engine also finds under another spelling: a name longer
   * than it keeps, or another casing where names are case-insensitive.
   */
  respelled?: { create: string; drop: string; stored: string; requested: string };
}

/**
 * One piece of session state. The tools of a source share its connections,
 * and DBHub does not reset a connection between calls, so what a call leaves
 * on a session is there for whichever caller is handed it next.
 */
export interface SessionStateCase {
  /** What the statement changes, as the test names it: "the search path". */
  state: string;
  /** A statement that changes it for the rest of the session. */
  change: string;
  /** Selects the state as `v`. The same statement must read the same value until the state changes. */
  read: string;
  /**
   * What `read` returns, as text, on a session the change is in effect on. A
   * new session must read something else, or the test could not tell.
   */
  changed: string;
  /**
   * Whether a later call sees the change a writable tool made. Neither answer
   * is a fault: the test pins what the engine and its driver do, and
   * docs/docs/config/access-control.mdx lists it.
   */
  leftByWritableTool: boolean;
  /**
   * Set where a read-only tool can make the change too, with how. The test
   * then requires that, so closing the gap fails it until the entry is removed.
   */
  knownGap?: string;
}

/**
 * More than any connector's pool holds, so that reads sent together are spread
 * over every connection the pool has, the one that ran the change included.
 */
const CONCURRENT_READS = 16;

// The tool response formats documented in docs/docs/tools/execute-sql.mdx.
// Compare instants in UTC because PostgreSQL and DuckDB use the session offset.
const VALUE_FORMATS = {
  date: '2024-03-01',
  timestamp: '2024-03-01 12:34:56',
  timestampMicros: '2024-03-01 12:34:56.123456',
  instant: '2024-03-01T03:34:56.000Z',
  time: '12:34:56',
  bigInteger: '9007199254740993',
  binary: '0x48656c6c6f',
  nullDate: null,
};
type ValueKind = keyof typeof VALUE_FORMATS;

interface ValueFormatConfig {
  /** Use null for a type the engine lacks. The instant is 12:34:56 at +09:00. */
  expressions: Record<ValueKind, string | null>;
  from?: string;
  /** Exact exceptions, evaluated in the host timezone under test. */
  knownGaps?: () => Partial<Record<ValueKind, string>>;
}

function instantUtc(value: unknown): string {
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}(?:\.\d+)?)([+-]\d{2})(?::?(\d{2}))?$/.exec(String(value));
  assert.isNotNull(match, `Expected a timestamp with UTC offset, got ${value}`);
  const [, date, time, hours, minutes = '00'] = match;
  return new Date(`${date}T${time}${hours}:${minutes}`).toISOString();
}

/**
 * The shared tests create `users` with columns `id`, `name`, ... unquoted, and
 * engines differ in how they report such identifiers back (Oracle folds them
 * to `USERS`, `ID`, `NAME`). Lookups by name here are therefore
 * case-insensitive; the engine-specific suites assert the exact casing.
 */
function sameIdentifier(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function findColumn<T extends { column_name: string }>(columns: T[], name: string): T | undefined {
  return columns.find((col) => sameIdentifier(col.column_name, name));
}

function rowValue(row: Record<string, unknown>, key: string): unknown {
  const actual = Object.keys(row).find((k) => sameIdentifier(k, key));
  return actual === undefined ? undefined : row[actual];
}

/** A started Testcontainers database satisfies this as is. */
export interface TestContainer {
  getConnectionUri(): string;
  stop(): Promise<unknown>;
}

/**
 * Base class for database integration tests that provides common test patterns
 */
export abstract class IntegrationTestBase<TContainer extends TestContainer> {
  protected container!: TContainer;
  public connector!: Connector;
  public connectionString!: string;
  public config: DatabaseTestConfig;

  constructor(config: DatabaseTestConfig) {
    this.config = config;
  }

  /**
   * Abstract methods that must be implemented by specific database test classes
   */
  abstract createContainer(): Promise<TContainer>;
  abstract createConnector(): Connector;
  abstract setupTestData(connector: Connector): Promise<void>;

  /**
   * Setup method to be called in beforeAll
   */
  async setup(): Promise<void> {
    console.log('Starting database container...');

    this.container = await this.createContainer();
    console.log('Container started, getting connection details...');

    this.connectionString = this.container.getConnectionUri();
    console.log('Connection URI:', this.connectionString);

    this.connector = this.createConnector();
    await this.connector.connect(this.connectionString);
    console.log('Connected to database');

    await this.setupTestData(this.connector);
    console.log('Test data setup complete');
  }

  /**
   * Cleanup method to be called in afterAll
   */
  async cleanup(): Promise<void> {
    // Stop the container even if disconnecting throws: a connector error
    // here must not leak a running container into the next suite (or onto
    // the CI runner). A disconnect that never settles is bounded only by the
    // integration project's hookTimeout, not by this block.
    try {
      if (this.connector) {
        await this.connector.disconnect();
      }
    } finally {
      if (this.container) {
        await this.container.stop();
      }
    }
  }

  /**
   * Register setup/cleanup for the enclosing describe. `startupTimeoutMs`
   * covers the image pull and database startup; teardown takes no timeout of
   * its own so that it gets the integration project's hookTimeout.
   */
  registerLifecycle(startupTimeoutMs = 120_000): void {
    beforeAll(() => this.setup(), startupTimeoutMs);
    afterAll(() => this.cleanup());
  }

  /**
   * Run `fn` against a separate connector connected to this suite's database
   * with `config`, disconnecting it afterwards whatever happens.
   */
  async withConnector<T>(
    config: ConnectorConfig | undefined,
    fn: (connector: Connector) => Promise<T>
  ): Promise<T> {
    const connector = this.createConnector();
    try {
      await connector.connect(this.connectionString, undefined, config);
      return await fn(connector);
    } finally {
      await connector.disconnect();
    }
  }

  /** Check the common metrics, leaving engine-specific limits and notes to each suite. */
  async checkHealth() {
    const { connections, buffer_cache: cache, notes } = await this.connector.getHealthCheck!();
    assert.isDefined(connections);
    assert.isDefined(cache);
    expect(connections.total).toBeGreaterThanOrEqual(0);
    expect(connections.active).toBeGreaterThanOrEqual(0);
    expect(connections.idle).toBeGreaterThanOrEqual(0);
    expect(connections.idle_in_transaction).toBeGreaterThanOrEqual(0);
    if (this.connector.id === 'postgres') {
      expect(connections.idle_in_transaction_aborted).toBeGreaterThanOrEqual(0);
    } else {
      expect(connections.idle_in_transaction_aborted).toBeUndefined();
    }
    const reads = cache.blocks_hit + cache.blocks_read;
    if (reads > 0) {
      expect(cache.hit_ratio_pct).toBeGreaterThanOrEqual(0);
      expect(cache.hit_ratio_pct).toBeLessThanOrEqual(100);
    } else {
      expect(cache.hit_ratio_pct).toBeNull();
    }
    return { connections, reads, notes };
  }

  /** Every shared suite a connector runs; `config` gates what an engine lacks. */
  createCommonTests(): void {
    this.createSchemaTests();
    this.createTableTests();
    this.createSQLExecutionTests();
    this.createValueFormatTests();
    this.createConnectStallTests();
    if (this.config.supportsStoredProcedures) {
      this.createStoredProcedureTests();
    }
    this.createCommentTests();
    this.createErrorHandlingTests();
    this.createMaxRowsTests();
    this.createReadonlyBackstopTests();
    this.createSessionStateTests();
    if (this.config.catalog) {
      this.createCatalogContractTests(this.config.catalog);
    }
  }

  /**
   * What every batched catalog read answers, whichever engine runs it: a group
   * reads what each relation reads alone, keyed by the names as requested,
   * and a relation that is not there is left out.
   */
  createCatalogContractTests({ schema, table, view, respelled }: CatalogContractConfig): void {
    const missing = 'dbhub_no_such_relation';
    const columnNames = async (relation: string) =>
      (await this.connector.getTableSchema(relation, schema)).map((column) => column.column_name);
    // Index order is the catalog's, which engines sort differently from getTableIndexes.
    const indexNames = async (relation: string) =>
      (await this.connector.getTableIndexes(relation, schema)).map((index) => index.index_name).sort();
    const sorted = (names: Map<string, string[]>) =>
      new Map([...names].map(([relation, values]) => [relation, [...values].sort()]));

    describe('Catalog reads for a group of relations', () => {
      it('reads column details as each relation reads alone', async () => {
        const columns = await this.connector.getColumns!(schema, [table, missing, view]);
        expect(columns).toEqual(new Map([
          [table, await this.connector.getTableSchema(table, schema)],
          [view, await this.connector.getTableSchema(view, schema)],
        ]));
        expect(columns.get(table)!.length).toBeGreaterThan(0);
        expect(columns.get(view)!.length).toBeGreaterThan(0);
      });

      it('reads column names in the order of the details', async () => {
        expect(await this.connector.getColumnNames!(schema, [view, missing, table])).toEqual(new Map([
          [table, await columnNames(table)],
          [view, await columnNames(view)],
        ]));
      });

      it('reads index names, leaving out a relation that has none', async () => {
        const names = sorted(await this.connector.getIndexNames!(schema, [table, missing]));
        expect(names).toEqual(new Map([[table, await indexNames(table)]]));
        expect(names.get(table)!.length).toBeGreaterThan(0);
      });

      it('answers no names with an empty map', async () => {
        expect(await this.connector.getColumns!(schema, [])).toEqual(new Map());
        expect(await this.connector.getColumnNames!(schema, [])).toEqual(new Map());
        expect(await this.connector.getIndexNames!(schema, [])).toEqual(new Map());
      });

      it('leaves out a relation that is not there, alone or in a group', async () => {
        for (const names of [[missing], [missing, `${missing}_2`]]) {
          expect(await this.connector.getColumns!(schema, names)).toEqual(new Map());
          expect(await this.connector.getColumnNames!(schema, names)).toEqual(new Map());
          expect(await this.connector.getIndexNames!(schema, names)).toEqual(new Map());
        }
      });

      if (respelled) {
        const { create, drop, stored, requested } = respelled;
        it('keys a single relation by the name as requested, however the catalog spells it', async () => {
          await this.connector.executeSQL(create, {});
          try {
            expect(await this.connector.getColumns!(schema, [requested])).toEqual(
              new Map([[requested, await this.connector.getTableSchema(stored, schema)]])
            );
            expect(await this.connector.getColumnNames!(schema, [requested])).toEqual(
              new Map([[requested, await columnNames(stored)]])
            );
            expect(sorted(await this.connector.getIndexNames!(schema, [requested]))).toEqual(
              new Map([[requested, await indexNames(stored)]])
            );
            expect((await columnNames(stored)).length).toBeGreaterThan(0);
            expect((await indexNames(stored)).length).toBeGreaterThan(0);
          } finally {
            await this.connector.executeSQL(drop, {});
          }
        });
      }
    });
  }

  /** The connect-stall contract (see connect-stall.ts), against this suite's server. */
  createConnectStallTests(): void {
    const { connectStall } = this.config;
    if (connectStall === null) {
      return;
    }
    describeConnectStall({
      config: connectStall,
      dsn: () => this.connectionString,
      createConnector: () => this.createConnector(),
    });
  }

  /**
   * Assert, from the server's own view of `connector`'s session, whether it
   * is TLS-encrypted. Implemented by the suites that call createSSLTests().
   */
  protected expectSessionEncryption?(connector: Connector, encrypted: boolean): Promise<void>;

  /**
   * `sslmode=disable` and `sslmode=require` against the test container, whose
   * DSN must not already carry an sslmode.
   *
   * The container may have no TLS set up, so `require` passes either with an
   * encrypted session or with a connection refused for that reason
   * (`requireFailure`).
   */
  createSSLTests({ requireFailure = /SSL|does not support SSL/ }: { requireFailure?: RegExp } = {}): void {
    const dsnWith = (sslmode: string): string =>
      `${this.connectionString}${this.connectionString.includes('?') ? '&' : '?'}sslmode=${sslmode}`;

    describe('SSL Connection Tests', () => {
      it('should handle SSL mode disable connection', async () => {
        const connector = this.createConnector();
        try {
          await connector.connect(dsnWith('disable'));
          await this.expectSessionEncryption!(connector, false);
        } finally {
          await connector.disconnect();
        }
      });

      it('should handle SSL mode require connection', async () => {
        const connector = this.createConnector();
        try {
          await connector.connect(dsnWith('require'));
        } catch (error) {
          // A failed connect() has already torn its own pool down.
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toMatch(requireFailure);
          return;
        }
        try {
          await this.expectSessionEncryption!(connector, true);
        } finally {
          await connector.disconnect();
        }
      });
    });
  }

  createSchemaTests(): void {
    describe('Schema Operations', () => {
      it('should list schemas', async () => {
        const schemas = await this.connector.getSchemas();
        this.config.expectedSchemas.forEach(expectedSchema => {
          expect(schemas).toContain(expectedSchema);
        });
      });

      it('should list tables in default schema', async () => {
        const tables = await this.connector.getTables();
        this.config.expectedTables.forEach(expectedTable => {
          expect(tables).toContain(expectedTable);
        });
      });

      if (this.config.testSchema && this.config.expectedTestSchemaTable) {
        it('should list tables in specific schema', async () => {
          const tables = await this.connector.getTables(this.config.testSchema);
          expect(tables).toContain(this.config.expectedTestSchemaTable);
        });
      }

      it('should list views without overlapping tables', async () => {
        // Verifies getViews() is wired and its query executes against the real
        // database. getTables() (tables, never views) and getViews() must be disjoint.
        const tables = await this.connector.getTables();
        const views = await this.connector.getViews();
        expect(Array.isArray(views)).toBe(true);

        const tableSet = new Set(tables);
        for (const view of views) {
          expect(tableSet.has(view)).toBe(false);
        }
      });

    });
  }

  createTableTests(): void {
    describe('Table Schema Operations', () => {
      it('should get table schema for users table', async () => {
        const schema = await this.connector.getTableSchema('users');
        expect(schema.length).toBeGreaterThan(0);

        const idColumn = findColumn(schema, 'id');
        expect(idColumn).toBeDefined();
        expect(idColumn?.is_nullable).toBe('NO');

        const nameColumn = findColumn(schema, 'name');
        expect(nameColumn).toBeDefined();
      });

      it('should get table indexes', async () => {
        const indexes = await this.connector.getTableIndexes('users');
        expect(indexes.length).toBeGreaterThan(0);

        const primaryIndex = indexes.find(idx => idx.is_primary);
        expect(primaryIndex).toBeDefined();
        expect(primaryIndex?.column_names.some((c) => sameIdentifier(c, 'id'))).toBe(true);
      });
    });
  }

  createSQLExecutionTests(): void {
    describe('SQL Execution', () => {
      it('should execute INSERT and SELECT', async () => {
        const insertResult = await this.connector.executeSQL(
          "INSERT INTO users (name, email, age) VALUES ('Test User', 'test@example.com', 25)", {}
        );
        expect(insertResult).toBeDefined();

        const selectResult = await this.connector.executeSQL(
          "SELECT * FROM users WHERE email = 'test@example.com'", {}
        );
        expect(selectResult.resultSets[0].rows).toHaveLength(1);
        expect(rowValue(selectResult.resultSets[0].rows[0], 'name')).toBe('Test User');
        expect(Number(rowValue(selectResult.resultSets[0].rows[0], 'age'))).toBe(25);
      });

      it('should keep every column when names repeat', async () => {
        // Every driver's default row object is keyed by column name, so the
        // second `n` used to overwrite the first (bytebase/dbhub#484). The
        // first column keeps its name; the repeat is suffixed `_1`.
        const result = await this.connector.executeSQL(
          'SELECT COUNT(*) AS n, COUNT(*) + 1 AS n FROM users', {}
        );
        expect(result.resultSets[0].rows).toHaveLength(1);
        const row = result.resultSets[0].rows[0];
        expect(Object.keys(row)).toHaveLength(2);
        const first = Number(rowValue(row, 'n'));
        expect(first).toBeGreaterThanOrEqual(3);
        expect(Number(rowValue(row, 'n_1'))).toBe(first + 1);
      });

      const begin = this.config.beginTransaction;
      if (begin) {
        it('should persist a batch that commits its own transaction and discard one that rolls back', async () => {
          // The whole batch has to reach one session for either to hold.
          const countTransactionUsers = async (): Promise<number> => {
            const result = await this.connector.executeSQL(
              "SELECT COUNT(*) AS n FROM users WHERE email LIKE 'tx%@example.com'", {}
            );
            return Number(rowValue(result.resultSets[0].rows[0], 'n'));
          };

          await this.connector.executeSQL(`
            ${begin};
            INSERT INTO users (name, email, age) VALUES ('Transaction User 1', 'tx1@example.com', 45);
            INSERT INTO users (name, email, age) VALUES ('Transaction User 2', 'tx2@example.com', 50);
            COMMIT;
          `, {});
          expect(await countTransactionUsers()).toBe(2);

          await this.connector.executeSQL(`
            ${begin};
            INSERT INTO users (name, email, age) VALUES ('Transaction User 3', 'tx3@example.com', 55);
            ROLLBACK;
          `, {});
          expect(await countTransactionUsers()).toBe(2);
        });
      }
    });
  }

  /**
   * A row-returning statement over `users`, ordered by id, that carries its
   * own limit of `rows` in the engine's syntax.
   */
  protected userLimitedSQL(rows: number): string {
    return `SELECT * FROM users ORDER BY id LIMIT ${rows}`;
  }

  createValueFormatTests(): void {
    const { expressions, from = '', knownGaps } = this.config.valueFormat;
    const kinds = (Object.keys(VALUE_FORMATS) as ValueKind[]).filter(kind => expressions[kind] !== null);
    const columns = kinds.map(kind => `${expressions[kind]} AS v_${kind}`).join(', ');

    describe('Value formats', () => {
      afterEach(() => vi.unstubAllEnvs());

      // UTC hides accidental conversions of date-only and wall-clock values.
      it.each(['Asia/Tokyo', 'America/Chicago'])('serializes a result row on a host in %s', async (tz) => {
        vi.stubEnv('TZ', tz);
        const result = await this.connector.executeSQL(`SELECT ${columns}${from}`, {});
        const response = createToolSuccessResponse(result.resultSets[0].rows[0]);
        const row = JSON.parse(response.content[0].text).data;
        const gaps = knownGaps?.();
        for (const kind of kinds) {
          const value = rowValue(row, `v_${kind}`);
          const actual = kind === 'instant' && !gaps?.instant ? instantUtc(value) : value;
          expect(actual, kind).toBe(gaps?.[kind] ?? VALUE_FORMATS[kind]);
        }
      });
    });
  }

  /**
   * sql-row-limiter.test.ts covers the text of every rewrite. These prove the
   * rewritten SQL runs on the real engine, and that the connector drops the
   * probe row and flags the result set.
   */
  createMaxRowsTests(): void {
    describe('maxRows', () => {
      const names = (rows: Record<string, unknown>[]): unknown[] =>
        rows.map((row) => rowValue(row, 'name'));

      it('should cap a SELECT and flag it truncated', async () => {
        const sql = 'SELECT * FROM users ORDER BY id';
        const result = await this.connector.executeSQL(sql, { maxRows: 2 });

        // The dropped probe row must not surface as a spurious extra result set.
        expect(result.resultSets).toHaveLength(1);
        expect(names(result.resultSets[0].rows)).toEqual(['John Doe', 'Jane Smith']);
        // The cap provably cut off rows (users has more than 2)
        expect(result.resultSets[0].truncated).toBe(true);
        // The echoed SQL is the original statement, not the probe rewrite
        expect(result.resultSets[0].sql).toBe(sql);
      });

      it('should not flag truncated when the result has exactly maxRows rows', async () => {
        // Exactly 2 rows match and the cap is 2 — indistinguishable by count
        // alone, but the missing probe row proves the result is complete
        const result = await this.connector.executeSQL(
          'SELECT name FROM users WHERE id <= 2 ORDER BY id',
          { maxRows: 2 }
        );

        expect(result.resultSets[0].rows).toHaveLength(2);
        expect(result.resultSets[0].truncated).toBeUndefined();
      });

      it("should respect the statement's own limit when lower than maxRows", async () => {
        const result = await this.connector.executeSQL(this.userLimitedSQL(1), { maxRows: 3 });

        expect(names(result.resultSets[0].rows)).toEqual(['John Doe']);
        // The user's own limit fired, not the cap — no truncation flag
        expect(result.resultSets[0].truncated).toBeUndefined();
      });

      it("should cap the statement's own limit when higher than maxRows", async () => {
        const result = await this.connector.executeSQL(this.userLimitedSQL(10), { maxRows: 2 });

        expect(names(result.resultSets[0].rows)).toEqual(['John Doe', 'Jane Smith']);
        expect(result.resultSets[0].truncated).toBe(true);
      });

      it('should not affect non-SELECT queries', async () => {
        const insertResult = await this.connector.executeSQL(
          "INSERT INTO users (name, email, age) VALUES ('MaxRows Test', 'maxrows@example.com', 25)",
          { maxRows: 1 }
        );
        expect(insertResult.resultSets[0].rows).toHaveLength(0); // INSERTs don't return rows by default

        // Verify the insert worked
        const selectResult = await this.connector.executeSQL(
          "SELECT * FROM users WHERE email = 'maxrows@example.com'",
          {}
        );
        expect(names(selectResult.resultSets[0].rows)).toEqual(['MaxRows Test']);
      });

      it('should cap and flag each statement of a batch on its own', async () => {
        const result = await this.connector.executeSQL(
          'SELECT name FROM users ORDER BY id; SELECT name FROM users WHERE id = 1;',
          { maxRows: 2 }
        );

        // One resultSet per statement, in source order.
        expect(result.resultSets).toHaveLength(2);
        expect(names(result.resultSets[0].rows)).toEqual(['John Doe', 'Jane Smith']);
        expect(result.resultSets[0].truncated).toBe(true);
        expect(names(result.resultSets[1].rows)).toEqual(['John Doe']);
        expect(result.resultSets[1].truncated).toBeUndefined();
      });
    });
  }

  /**
   * `LIMIT offset, count` is MySQL, MariaDB and SQLite syntax, so only those
   * suites call this. The cap must land on the count and leave the offset
   * alone: a rewritten offset returns a different page with no error.
   */
  createOffsetCountLimitTests(): void {
    describe('maxRows with LIMIT offset, count', () => {
      const numbers = [1, 2, 3, 4, 5, 6].map((n) => `SELECT ${n} AS n`).join(' UNION ALL ');

      it.each([
        { label: 'keeps an offset above the cap', limit: '4, 2', maxRows: 1, rows: [5], truncated: true },
        { label: 'caps the count behind an offset below the cap', limit: '1, 4', maxRows: 2, rows: [2, 3], truncated: true },
        { label: 'leaves a count within the cap alone', limit: '4, 2', maxRows: 2, rows: [5, 6], truncated: undefined },
      ])('$label (LIMIT $limit, maxRows $maxRows)', async ({ limit, maxRows, rows, truncated }) => {
        const result = await this.connector.executeSQL(
          `SELECT n FROM (${numbers}) AS t ORDER BY n LIMIT ${limit}`,
          { maxRows }
        );

        expect(result.resultSets[0].rows.map((row) => Number(rowValue(row, 'n')))).toEqual(rows);
        expect(result.resultSets[0].truncated).toBe(truncated);
      });
    });
  }

  createReadonlyBackstopTests(): void {
    describe('Per-tool readonly engine backstop (options.readonly)', () => {
      // The realistic config: the connection is writable (read-only and
      // writable tools share it) and read-only is enforced per execution by
      // the engine, behind the keyword classifier.
      it('should not persist a write under options.readonly, and stay writable for later calls', async () => {
        await this.withConnector(undefined, async (connector) => {
          const write = connector.executeSQL(
            "INSERT INTO users (name, email) VALUES ('ro', 'ro@example.com')",
            { readonly: true }
          );
          if (this.config.readonlyWriteError) {
            await expect(write).rejects.toThrow(this.config.readonlyWriteError);
          } else {
            await write;
          }
          // Reads still work under the backstop, and show nothing was written.
          const check = await connector.executeSQL(
            "SELECT COUNT(*) AS n FROM users WHERE email = 'ro@example.com'",
            { readonly: true }
          );
          expect(Number(rowValue(check.resultSets[0].rows[0], 'n'))).toBe(0);

          // The read-only call must not leave the session read-only: the same
          // connection serves writable tools too.
          const insert = await connector.executeSQL(
            "INSERT INTO users (name, email) VALUES ('rw', 'rw@example.com')", {}
          );
          expect(insert.resultSets[0].rowCount).toBe(1);
          await connector.executeSQL("DELETE FROM users WHERE email = 'rw@example.com'", {});
        });
      });
    });
  }

  /**
   * What one call to `execute_sql` can leave on a session for the next call,
   * through the tool itself: its read-only check, then the connector. The
   * source is opened as one that a writable tool shares, which is where the
   * tool's own check and the engine's transaction are all there is.
   *
   * A read-only tool must leave nothing. What a writable tool leaves is
   * recorded per engine in `leftByWritableTool`.
   */
  createSessionStateTests(): void {
    describe('Session state between calls to one source', () => {
      for (const { state, change, read, changed, leftByWritableTool, knownGap } of this.config.sessionState) {
        const readOnlyName =
          knownGap === undefined
            ? `a read-only tool cannot change ${state} for a later call`
            : `known gap: a read-only tool can change ${state} for a later call (${knownGap})`;

        it(readOnlyName, async () => {
          await this.withExecuteSql(true, async (call) => {
            const before = await this.readNewSession(call, read, changed);
            // Refused, or run and undone: either way nothing may be left.
            await call(change);
            const after = await this.readState(call, read, CONCURRENT_READS);

            if (knownGap === undefined) {
              expect(after).toEqual(after.map(() => before));
            } else {
              expect(after, `${state} is no longer left behind: remove its knownGap`).toContain(changed);
            }
          });
        });

        it(`a writable tool's change to ${state} ${leftByWritableTool ? 'is' : 'is not'} there for a later call`, async () => {
          await this.withExecuteSql(false, async (call) => {
            const before = await this.readNewSession(call, read, changed);
            expect(await call(change)).toMatchObject({ success: true });
            const after = await this.readState(call, read, CONCURRENT_READS);

            if (leftByWritableTool) {
              expect(after).toContain(changed);
            } else {
              expect(after).toEqual(after.map(() => before));
            }
          });
        });
      }
    });
  }

  /**
   * The seed of random() is session state too, on the engines that have
   * setseed(), but it cannot be read back, so it is not a SessionStateCase.
   * Two draws that each follow the same seed are equal when the seed reached
   * the later call. A read-only tool may call setseed(): refusing it would
   * refuse a repeatable sample (`SELECT setseed(0.5); SELECT ... ORDER BY
   * random()`), which is a read.
   */
  createRandomSeedTest(): void {
    describe('Session state between calls to one source', () => {
      it('known gap: a read-only tool can seed random() for a later call', async () => {
        await this.withExecuteSql(true, async (call) => {
          const draws: string[] = [];
          for (let i = 0; i < 2; i++) {
            expect(await call('SELECT setseed(0.5)')).toMatchObject({ success: true });
            // One call at a time, so the pool hands back the session that was seeded.
            draws.push(...(await this.readState(call, 'SELECT random() AS v', 1)));
          }
          expect(draws[0], 'the seed is no longer left behind: this is no longer a gap').toBe(draws[1]);
        });
      });
    });
  }

  /**
   * Runs `fn` with this database as a source whose one tool is `execute_sql`,
   * read-only or not. `call` is that tool's handler and returns its envelope.
   * Only the TOML loader marks a source whose tools are all read-only, so
   * SQLite and DuckDB open the database writable here, as they do for a
   * source that a writable tool shares.
   */
  private async withExecuteSql<T>(
    readonly: boolean,
    fn: (call: (sql: string) => Promise<any>) => Promise<T>
  ): Promise<T> {
    const source = 'session_state';
    const manager = new ConnectorManager();
    try {
      await manager.start({
        sources: [{ id: source, type: this.connector.id, dsn: this.connectionString }],
        tools: [{ name: 'execute_sql', source, readonly }],
      });
      const handler = liveToolHandler(manager, source, 'execute_sql');
      return await fn(async (sql) => JSON.parse((await handler({ sql }, {})).content[0].text));
    } finally {
      await manager.disconnect();
    }
  }

  /** What `read` selects on a session nothing has changed, which must not be the changed value already. */
  private async readNewSession(call: (sql: string) => Promise<any>, read: string, changed: string): Promise<string> {
    const [before] = await this.readState(call, read, 1);
    expect(before, 'the state already reads as changed, so the change cannot be seen').not.toBe(changed);
    return before;
  }

  /** What `read` selects as `v`, from `count` calls made at once, as text. */
  private async readState(call: (sql: string) => Promise<any>, read: string, count: number): Promise<string[]> {
    const answers = await Promise.all(Array.from({ length: count }, () => call(read)));
    return answers.map((answer) => {
      expect(answer, read).toMatchObject({ success: true });
      return String(rowValue(answer.data.statements[0].rows[0], 'v'));
    });
  }

  createStoredProcedureTests(): void {
    describe('Stored Procedures', () => {
      it('should list stored procedures', async () => {
        const procedures = await this.connector.getStoredProcedures();
        if (this.config.expectedStoredProcedures) {
          this.config.expectedStoredProcedures.forEach(expectedProc => {
            expect(procedures).toContain(expectedProc);
          });
        }
      });

      if (this.config.expectedStoredProcedures?.length) {
        it('should get stored procedure details', async () => {
          const procedureName = this.config.expectedStoredProcedures![0];
          const procedure = await this.connector.getStoredProcedureDetail(procedureName);
          expect(procedure.procedure_name).toBe(procedureName);
          expect(procedure.procedure_type).toMatch(/function|procedure/);
        });
      }
    });
  }

  createCommentTests(): void {
    describe('Table and Column Comments', () => {
      it('should include description field in table schema columns', async () => {
        const schema = await this.connector.getTableSchema('users');
        expect(schema.length).toBeGreaterThan(0);

        // Every column should have the description field (even if null)
        for (const col of schema) {
          expect(col).toHaveProperty('description');
        }

        if (this.config.supportsComments) {
          // Databases with comments should return the descriptions we set
          const nameColumn = findColumn(schema, 'name');
          expect(nameColumn?.description).toBe('Full name of the user');

          const emailColumn = findColumn(schema, 'email');
          expect(emailColumn?.description).toBe('Unique email address');

          // Columns without comments should have null description
          const ageColumn = findColumn(schema, 'age');
          expect(ageColumn?.description).toBeNull();
        } else {
          // Databases without comment support (SQLite) should return null
          for (const col of schema) {
            expect(col.description).toBeNull();
          }
        }
      });

      if (this.config.supportsComments) {
        it('should return table comment via getTableComment', async () => {
          expect(this.connector.getTableComment).toBeDefined();
          const comment = await this.connector.getTableComment!('users');
          expect(comment).toBe('Application users');
        });

        it('should return null for table without comment', async () => {
          expect(this.connector.getTableComment).toBeDefined();
          const comment = await this.connector.getTableComment!('orders');
          expect(comment).toBeNull();
        });
      }
    });
  }

  createErrorHandlingTests(): void {
    describe('Error Handling', () => {
      it('should handle invalid SQL gracefully', async () => {
        await expect(
          this.connector.executeSQL('SELECT * FROM nonexistent_table', {})
        ).rejects.toThrow();
      });

      it('should handle connection errors', async () => {
        const newConnector = this.createConnector();
        await expect(
          newConnector.executeSQL('SELECT 1', {})
        ).rejects.toThrow(/Not connected to.*database/);
      });

      it('should handle invalid table schema requests', async () => {
        const result = await this.connector.getTableSchema('nonexistent_table');
        expect(Array.isArray(result)).toBe(true);
        expect(result.length).toBe(0);
      });

      it('should keep the failing statement and its parameters out of stderr', async () => {
        // A failing statement carries whatever the caller put in it, and stderr
        // is retained and read more widely than the database itself — on the
        // stdio transport it is the MCP client that collects it. The error is
        // re-thrown to the caller, so nothing needs to be logged here.
        // Parameters are passed because the connectors only reached their
        // logging on the parameterized path.
        const marker = 'dbhub_stderr_marker_value';
        const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});

        try {
          await expect(
            this.connector.executeSQL('SELECT * FROM nonexistent_table', {}, [marker])
          ).rejects.toThrow();

          const logged = stderr.mock.calls.map((args) => args.join(' ')).join('\n');
          expect(logged).not.toContain(marker);
          expect(logged).not.toContain('nonexistent_table');
        } finally {
          stderr.mockRestore();
        }
      });
    });
  }
}
