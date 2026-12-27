import type {
  Connector,
  ConnectorConfig,
  SqlConnectorType,
  DSNParser,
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
import { statementsOfResults } from "./mysql-family-result-statements.js";
import { parseJsonColumn } from "../utils/json-parser.js";
import { parseQueryResultSets } from "../utils/multi-statement-result-parser.js";
import { appendSqlComment, prepareSqlBatch } from "../utils/sql-comment.js";
import { SQLRowLimiter } from "../utils/sql-row-limiter.js";
import { dropCommentOnlyStatements } from "../utils/sql-parser.js";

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

export function castMySQLJson(field: MySQLField, next: () => unknown): any {
  // MySQL labels JSON as binary, so mysql2 needs an explicit UTF-8 encoding.
  // MariaDB marks JSON as LONGTEXT with a format tag and uses the connection encoding.
  // Read here, not by next(): the driver's own JSON.parse rounds an integer above 2^53.
  if (field.type === "JSON" || field.isDataTypeFormatJson?.() === true) {
    const text = field.string("utf8");
    return text === null ? null : parseJsonColumn(text);
  }
  return next();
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
export abstract class MySQLFamilyConnector implements Connector {
  abstract id: SqlConnectorType;
  abstract name: string;
  abstract dsnParser: DSNParser;

  // Source ID is set by ConnectorManager after cloning
  protected sourceId: string = "default";

  getId(): string {
    return this.sourceId;
  }

  abstract clone(): Connector;
  abstract connect(dsn: string, initScript?: string, config?: ConnectorConfig): Promise<void>;
  abstract disconnect(): Promise<void>;
  abstract executeSQL(sql: string, options: ExecuteOptions, parameters?: any[]): Promise<SQLResult>;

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

  async getTableIndexes(tableName: string, schema?: string): Promise<TableIndex[]> {
    return introspection.getTableIndexes(this.requireQuery(), tableName, schema);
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

  async getStoredProcedureDetail(procedureName: string, schema?: string): Promise<StoredProcedure> {
    return introspection.getStoredProcedureDetail(this.requireQuery(), procedureName, schema);
  }

  async getDefaultSchema(): Promise<string | null> {
    return introspection.getDefaultSchema(this.requireQuery());
  }

  /**
   * Run a statement batch the way both drivers need it run: split it, apply
   * the row cap (with a truncation probe row) and the attribution tag to each
   * statement, send the rewritten batch in one round trip, and turn what comes
   * back into one result set per statement.
   *
   * `runQuery` issues the rewritten SQL on the caller's dedicated connection
   * and resolves to `[results, fields]` as fetched positionally — rows as
   * arrays with the column metadata alongside — so parseQueryResultSets can
   * rebuild them under unique column names (bytebase/dbhub#484).
   */
  protected async executeStatements(
    sql: string,
    options: ExecuteOptions,
    runQuery: (processedSQL: string) => Promise<[results: any, fields: any]>
  ): Promise<SQLResult> {
    const { statements: allStatements, consistentSplit, sqlComment } = prepareSqlBatch(sql, this.id, options.sqlComment);
    if (!consistentSplit) {
      return this.executeAsWritten(sql, options, runQuery);
    }

    // The server answers a trailing comment with an OK packet of its own, so a
    // single statement would come back with an extra, empty result set. Leave
    // such pieces out of the batch.
    const statements = dropCommentOnlyStatements(allStatements, this.id);
    const probes: boolean[] = [];
    let processedSQL = sql;
    if (options.maxRows || sqlComment || statements.length < allStatements.length) {
      // The tag closes a trailing `--` or `#` comment. Without a tag, the
      // semicolon needs its own line, or the comment would swallow it and the
      // statement after it.
      const separator = sqlComment ? "; " : "\n;\n";
      processedSQL = statements.map((statement) => {
        const rewrite = SQLRowLimiter.applyMaxRowsWithTruncationProbe(statement, options.maxRows, this.id);
        probes.push(rewrite.probeApplied);
        return appendSqlComment(rewrite.sql, sqlComment);
      }).join(separator);
      if (sql.trimEnd().endsWith(";")) processedSQL += ";";
    }

    const [results, fields] = await runQuery(processedSQL);
    const resultSets = parseQueryResultSets(results, statements, fields);
    if (resultSets.length === probes.length) {
      resultSets.forEach((set, i) => SQLRowLimiter.flagTruncation(set, options.maxRows, probes[i]));
    }
    return { resultSets };
  }

  /**
   * Run a batch whose statement boundaries depend on the server's sql_mode.
   * Rebuilding it could expose commented SQL, so it is sent as written: no
   * LIMIT and no tag are added, and the rows are capped here.
   *
   * Which statement a result set belongs to is known only afterwards, and not
   * always (see statementsOfResults). Where it is not, the sets carry no `sql`:
   * no name is better than the wrong one.
   */
  private async executeAsWritten(
    sql: string,
    options: ExecuteOptions,
    runQuery: (processedSQL: string) => Promise<[results: any, fields: any]>
  ): Promise<SQLResult> {
    const [results, fields] = await runQuery(sql);
    const resultSets = parseQueryResultSets(results, undefined, fields);
    const statements = statementsOfResults(sql, resultSets.length, this.id);
    resultSets.forEach((set, i) => {
      set.sql = statements?.[i];
      SQLRowLimiter.flagTruncation(set, options.maxRows, true);
    });
    return { resultSets };
  }
}
