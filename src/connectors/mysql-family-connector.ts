import type {
  Connector,
  ConnectorConfig,
  ExecuteOptions,
  HealthCheckResult,
  SQLResult,
  StoredProcedure,
  TableColumn,
  TableIndex,
} from "./interface.js";
import { getMySQLFamilyHealthCheck } from "./mysql-family-health-check.js";
import * as introspection from "./mysql-family-introspection.js";
import type { MySQLFamilyQuery } from "./mysql-family-introspection.js";
import { parseQueryResultSets, statementsOfResults } from "./mysql-family-results.js";
import { closeQuietly } from "../utils/resource-cleanup.js";
import { parseJsonColumn } from "../utils/json-numbers.js";
import { requireMySQLLex } from "../utils/mysql-lex.js";
import { readMySQLBatch, type MySQLBatch } from "../utils/mysql-batch.js";
import { OmniError, type OmniDialect } from "../utils/omni-runtime.js";
import { checkSqlStatements } from "../utils/sql-comment.js";
import { flagTruncation, limitRows } from "../utils/sql-row-limiter.js";

/** The part of the typeCast hook shared by mysql2 and mariadb. */
interface MySQLField {
  type: string;
  /**
   * mariadb only: whether the server tagged the column as JSON. The driver's
   * typings leave it out. Before 3.5 the tag was the string property
   * `dataTypeFormat`.
   */
  isDataTypeFormatJson?(): boolean;
  string(encoding?: string): string | null;
}

export function castMySQLColumn(field: MySQLField, next: () => unknown): any {
  // A DATE has no time zone. Let the driver apply its timezone rules only
  // to DATETIME and TIMESTAMP, so midnight cannot shift to the previous day.
  if (field.type === "DATE") return field.string();

  // MySQL labels JSON as binary, so mysql2 needs an explicit UTF-8 encoding.
  // MariaDB marks JSON as LONGTEXT with a format tag and uses the connection encoding.
  // Read here, not by next(): the driver's own JSON.parse rounds an integer above 2^53.
  if (field.type === "JSON" || field.isDataTypeFormatJson?.() === true) {
    const text = field.string("utf8");
    return text === null ? null : parseJsonColumn(text);
  }
  return next();
}

interface ParameterBinding {
  parameters?: unknown[];
  escape(value: unknown): string;
}

// Driver text formatters disagree about markers next to comments. Let Omni
// identify markers in the final batch and let the connection escape each value.
function bindParameters(
  sql: string,
  dialect: OmniDialect,
  binding: ParameterBinding,
  limits?: ReadonlyMap<number, number>
): string {
  const { parameters, escape } = binding;
  if (!parameters?.length) return sql;
  const reading = requireMySQLLex(sql, dialect);
  const offsets = reading.parameters;
  if (!reading.complete || reading.conditionalParameter || offsets.length !== parameters.length) {
    throw new Error("MySQL parameter count mismatch after rewriting SQL.");
  }
  const parts: string[] = [];
  let start = 0;
  let matched = 0;
  for (const [i, offset] of offsets.entries()) {
    let value = parameters[i];
    const cap = limits?.get(offset);
    if (cap !== undefined) {
      matched++;
      // Leave invalid counts for the server to diagnose.
      if (typeof value === "number" && Number.isInteger(value) && value > cap) value = cap;
      if (typeof value === "bigint" && value > BigInt(cap)) value = cap;
    }
    parts.push(sql.slice(start, offset), escape(value));
    start = offset + 1;
  }
  if (matched !== (limits?.size ?? 0)) throw new Error("Missing LIMIT parameter after rewriting SQL.");
  parts.push(sql.slice(start));
  return parts.join("");
}

/**
 * What the MySQL and MariaDB connectors have in common.
 *
 * The two speak the same SQL and read the same catalog, so introspection,
 * health checks and the shape of a statement batch are shared here. They
 * differ in their driver: how a pool is built, how a query is issued and
 * timed out, and how a timed-out connection is discarded. Those parts stay in
 * each subclass, which supplies them through `requireQuery` and the `runQuery`
 * callback of `executeStatements`.
 */
export abstract class MySQLFamilyConnector<Pool extends { end(): Promise<void> }> implements Connector {
  protected pool: Pool | null = null;
  abstract id: OmniDialect;

  constructor(readonly sourceId = "default") {}

  abstract connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void>;
  abstract executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult>;

  protected requirePool(): Pool {
    if (!this.pool) throw new Error("Not connected to database");
    return this.pool;
  }

  // A failed probe must release its pool even if closing it also fails.
  protected async discardPool(): Promise<void> {
    const pool = this.pool;
    this.pool = null;
    if (pool) await closeQuietly(() => pool.end());
  }

  async disconnect(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
  }

  /**
   * Row-array query adapter over the driver's pool, for the shared
   * introspection and health-check code. Must throw when not connected, so the
   * shared functions never see a missing pool.
   */
  protected abstract requireQuery(): MySQLFamilyQuery;

  async getSchemas(): Promise<string[]> {
    return introspection.getSchemas(this.requireQuery());
  }

  async getTables(schema?: string): Promise<string[]> {
    return introspection.getTables(this.requireQuery(), schema);
  }

  async getViews(schema?: string): Promise<string[]> {
    return introspection.getViews(this.requireQuery(), schema);
  }

  async getRelationSummaries(schema: string, type: "table" | "view") {
    return introspection.getRelationSummaries(this.requireQuery(), schema, type);
  }

  async getTablesAndViews(schema?: string) {
    return introspection.getTablesAndViews(this.requireQuery(), schema);
  }

  async getColumnNames(schema: string, tables: readonly string[]) {
    return introspection.getColumnNames(this.requireQuery(), schema, tables);
  }

  async getIndexNames(schema: string, tables: readonly string[]) {
    return introspection.getIndexNames(this.requireQuery(), schema, tables);
  }

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    return introspection.getTableIndexes(this.requireQuery(), tableName, schema);
  }

  async getColumns(schema: string, relations: readonly string[]) {
    return introspection.getColumns(this.requireQuery(), schema, relations);
  }

  async getTableSchema(tableName: string, schema?: string): Promise<TableColumn[]> {
    return introspection.getTableSchema(this.requireQuery(), tableName, schema);
  }

  async getTableComment(tableName: string, schema?: string): Promise<string | null> {
    return introspection.getTableComment(this.requireQuery(), tableName, schema);
  }

  async getHealthCheck(): Promise<HealthCheckResult> {
    return getMySQLFamilyHealthCheck(this.requireQuery());
  }

  async getStoredProcedures(schema?: string, routineType?: "procedure" | "function"): Promise<string[]> {
    return introspection.getStoredProcedures(this.requireQuery(), schema, routineType);
  }

  async getRoutineSummaries(schema: string, type: StoredProcedure["procedure_type"]) {
    return introspection.getRoutineSummaries(this.requireQuery(), schema, type);
  }

  async getStoredProcedureDetail(procedureName: string, schema?: string, routineType?: StoredProcedure["procedure_type"]): Promise<StoredProcedure> {
    return introspection.getStoredProcedureDetail(this.requireQuery(), procedureName, schema, routineType);
  }

  async getDefaultSchema(): Promise<string | null> {
    return introspection.getDefaultSchema(this.requireQuery());
  }

  /** Send the batch once and keep the original SQL for result attribution. */
  protected async executeStatements(
    sql: string,
    options: ExecuteOptions,
    runQuery: (processedSQL: string) => Promise<[results: unknown, fields: unknown]>,
    binding?: ParameterBinding
  ): Promise<SQLResult> {
    const dialect = this.id;
    let query: ReturnType<typeof this.prepareStatements> | undefined;
    let available = true;
    try {
      const batch = readMySQLBatch(sql, dialect);
      if (batch) query = this.prepareStatements(batch, options);
    } catch (error) {
      // Without the parser the statements are not known. A read-only call
      // was refused before it got here; any other still runs, as written.
      if (!(error instanceof OmniError)) throw error;
      available = false;
    }

    // If sql_mode can change the split, send the SQL untouched. The number
    // of results may still tell us which statements the server saw.
    const processed = query?.sql ?? sql;
    const [results, fields] = await runQuery(
      binding ? bindParameters(processed, dialect, binding, query?.limits) : processed
    );
    const resultSets = parseQueryResultSets(results, fields);
    let texts = query?.texts;
    if (!query && available) {
      // An attribution failure after execution must never invite a retry.
      try {
        texts = statementsOfResults(sql, resultSets.length, dialect);
      } catch (error) {
        if (!(error instanceof OmniError)) throw error;
      }
    }
    const matched = texts?.length === resultSets.length;
    resultSets.forEach((set, i) => {
      set.sql = matched ? texts?.[i] : undefined;
      // A CALL can return extra sets. Without a matching probe, cap every set locally.
      flagTruncation(set, options.maxRows, !query || !matched || query.probes[i]);
    });
    return { resultSets };
  }

  /** Rewrite only the statements that need a limit or tag, preserving surrounding whitespace. */
  private prepareStatements(batch: MySQLBatch, options: ExecuteOptions) {
    const dialect = this.id;
    const { statements, tail } = batch;
    const texts = statements.map(({ text }) => text);
    const checks = options.sqlComment || options.maxRows ? checkSqlStatements(texts, dialect) : undefined;
    const sqlComment = checks?.canTag ? options.sqlComment : undefined;
    // Do not change statements stored in a routine.
    const limitable = options.maxRows && !checks?.definesRoutine;
    const probes: boolean[] = [];
    const limits = new Map<number, number>();
    let position = 0;
    const processedSQL = statements.map(({ raw, text }) => {
      const rewrite = limitable
        ? limitRows(text, options.maxRows, dialect)
        : { sql: text, probeApplied: true };
      probes.push(rewrite.probeApplied);
      if (rewrite.limitParameter !== undefined && options.maxRows) {
        limits.set(position + raw.indexOf(text) + rewrite.limitParameter, options.maxRows + 1);
      }

      // Split has already excluded the delimiter. Any trailing semicolon
      // here is part of a comment or routine and must stay there.
      const rewritten = sqlComment ? `${rewrite.sql}\n/*${sqlComment}*/` : rewrite.sql;
      const output = rewritten === text ? raw : raw.replace(text, () => rewritten);
      position += output.length + 1; // Include the separator before the next statement.
      return output;
    }).join(";") + tail;

    return { sql: processedSQL, texts, probes, limits };
  }
}
