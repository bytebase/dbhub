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
import { readMySQLBatch, type MySQLBatch } from "../utils/mysql-batch.js";
import { OmniError, type OmniDialect } from "../utils/omni-runtime.js";
import { appendSqlComment, canTag, definesRoutine } from "../utils/sql-comment.js";
import { SQLRowLimiter } from "../utils/sql-row-limiter.js";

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
  abstract id: OmniDialect;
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
   * Run a statement batch the way both drivers need it run: find its
   * statements, apply the row cap (with a truncation probe row) and the
   * attribution tag to each, send the batch in one round trip, and turn what
   * comes back into one result set per statement.
   *
   * The batch that is sent is the caller's text. A statement the cap or the
   * tag changes is replaced where it stands, pieces that hold no SQL are left
   * out, and every other character is sent as written.
   *
   * `runQuery` issues the SQL on the caller's dedicated connection and
   * resolves to `[results, fields]` as fetched positionally — rows as arrays
   * with the column metadata alongside — so parseQueryResultSets can rebuild
   * them under unique column names (bytebase/dbhub#484).
   */
  protected async executeStatements(
    sql: string,
    options: ExecuteOptions,
    runQuery: (processedSQL: string) => Promise<[results: any, fields: any]>
  ): Promise<SQLResult> {
    const dialect = this.id;
    let batch: MySQLBatch | undefined;
    try {
      batch = readMySQLBatch(sql, dialect);
    } catch (error) {
      // Without the parser the statements are not known. A read-only call
      // was refused before it got here; any other still runs, as written.
      if (!(error instanceof OmniError)) throw error;
    }
    if (!batch) {
      return this.executeAsWritten(sql, options, runQuery);
    }

    const { statements } = batch;
    // Only tag a batch if every statement is safe to tag.
    const sqlComment = options.sqlComment && statements.every((statement) => canTag(statement.text, dialect))
      ? options.sqlComment
      : undefined;
    // A batch that defines a routine gets no LIMIT anywhere. Omni ends a
    // body at a column named `end` (bytebase/omni#2437), so what follows in
    // the body reads as a statement of its own, and a LIMIT added there is
    // stored with the routine. Rows of such a batch are capped below.
    const limitable = !statements.some((statement) => definesRoutine(statement.text, dialect));
    const probes: boolean[] = [];
    const processedSQL = statements.map((statement, i) => {
      // A LIMIT belongs to one statement. Rows of anything else are capped below.
      const rewrite = limitable && statement.single
        ? SQLRowLimiter.applyMaxRowsWithTruncationProbe(statement.text, options.maxRows, dialect)
        : { sql: statement.text, probeApplied: true };
      probes.push(rewrite.probeApplied);
      let rewritten = appendSqlComment(rewrite.sql, sqlComment);
      // The limit and the tag go ahead of a `;` that ends the text, as ahead
      // of a statement's terminator. This text has none (that is the `;` after
      // it), so the one it ends with closes a comment (`-- note;`), or ends a
      // body that was left open. Put after the limit or the tag it would end
      // the statement a second time, which the servers reject.
      if (rewritten !== statement.text && statement.text.endsWith(";")) {
        rewritten = rewritten.slice(0, -1);
      }
      const written = sql.slice(statement.start, statement.end);
      const lead = written.length - written.trimStart().length;
      return written.slice(0, lead)
        + rewritten
        + written.slice(lead + statement.text.length)
        + (i < statements.length - 1 ? ";" : batch.tail);
    }).join("");

    const [results, fields] = await runQuery(processedSQL);
    const resultSets = parseQueryResultSets(results, statements.map((statement) => statement.text), fields);
    // More results than statements: a CALL, or a statement boundary that was
    // missed. No LIMIT can be matched to a result then, so every one is capped.
    const matched = resultSets.length === statements.length;
    resultSets.forEach((set, i) => SQLRowLimiter.flagTruncation(set, options.maxRows, !matched || probes[i]));
    return { resultSets };
  }

  /**
   * Run a batch whose statements the text does not settle (see
   * readMySQLBatch): most often one whose boundaries depend on the server's
   * sql_mode. Changing it could expose commented SQL, so it is sent as
   * written: no LIMIT and no tag are added, and the rows are capped here.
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
