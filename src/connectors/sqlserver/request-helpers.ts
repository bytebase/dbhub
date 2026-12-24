import sql from "mssql";
import type { DatabaseMessage } from "../interface.js";
import { isTaggable } from "../../utils/sql-comment.js";
import { stripCommentsAndStrings } from "../../utils/sql-parser.js";
import { findSqlServerWord, hasBlockedCall } from "../../utils/allowed-keywords.js";
import {
  readOnlyRules,
  sqlServerDynamicSqlKeywords,
  sqlServerPassThroughKeywords,
} from "../../utils/read-only-rules.js";

/**
 * Request-level helpers shared by the SQL Server connector's execution paths
 * (executeSQL / executeReadOnly in index.ts and the EXPLAIN emulation in
 * explain.ts), kept in one place so the paths cannot drift in how they bind
 * parameters, which read-only escapes they reject, or how a read-only
 * transaction is rolled back.
 */

/**
 * VARCHAR is encoded in the database collation's code page, so a character
 * outside it reaches the server as `?`. Text with any non-ASCII character is
 * therefore sent as NVARCHAR. ASCII text stays VARCHAR, which can seek an index
 * on a VARCHAR column that an NVARCHAR parameter might have to scan.
 *
 * The code page isn't known here, so accented text that it does hold, such as
 * `Zoë` in CP1252, is sent as NVARCHAR too and may now scan such an index.
 * `CAST(@p1 AS varchar(n))` in the tool's statement brings the seek back.
 */
function textType(value: string): typeof sql.VarChar | typeof sql.NVarChar {
  return /[^\x00-\x7f]/.test(value) ? sql.NVarChar : sql.VarChar;
}

/** INT, or BIGINT for a value that does not fit in 32 bits. */
function integerType(value: number): typeof sql.Int | typeof sql.BigInt {
  return value >= -2147483648 && value <= 2147483647 ? sql.Int : sql.BigInt;
}

/**
 * Bind positional parameters as @p1, @p2, ... inferring the SQL Server type
 * from each JavaScript value. Shared by every execution path so they cannot
 * drift in how a given value is typed.
 *
 * Works for `batch` as well as `query`: node-mssql prepends the matching
 * DECLARE/SET statements when the request is a batch.
 */
export function bindParameters(request: sql.Request, parameters?: any[]): void {
  if (!parameters || parameters.length === 0) {
    return;
  }

  parameters.forEach((param, index) => {
    const paramName = `p${index + 1}`;
    if (typeof param === 'string') {
      request.input(paramName, textType(param), param);
    } else if (typeof param === 'number') {
      if (Number.isInteger(param)) {
        request.input(paramName, integerType(param), param);
      } else {
        request.input(paramName, sql.Float, param);
      }
    } else if (typeof param === 'boolean') {
      request.input(paramName, sql.Bit, param);
    } else if (param === null || param === undefined) {
      request.input(paramName, sql.VarChar, param);
    } else if (Array.isArray(param)) {
      // For arrays, convert to JSON string
      const json = JSON.stringify(param);
      request.input(paramName, textType(json), json);
    } else {
      // For objects, convert to JSON string
      const json = JSON.stringify(param);
      request.input(paramName, textType(json), json);
    }
  });
}

const TRANSACTION_CONTROL: readonly string[] = ["commit", "rollback"];

/**
 * Reject the constructs that escape SQL Server's read-only guards, for use by
 * both read-only execution paths.
 *
 * - Dynamic SQL: can carry hidden COMMIT/ROLLBACK inside string literals that
 *   stripCommentsAndStrings removes
 * - Pass-through data sources: execute on a remote or ad-hoc source, so a local
 *   rollback never reaches them
 * - COMMIT/ROLLBACK, when `transactionControl` is set: would end the wrapping
 *   transaction, letting writes persist. Only meaningful for the transaction
 *   path; the EXPLAIN path opens no transaction of its own.
 * - NEXT VALUE FOR, on that path too: it uses up a sequence value for good
 * - The other statements a rollback does not undo, such as USE and DBCC
 *
 * All come from readOnlyRules.sqlserver, which the classifier reads too, so the
 * two cannot drift apart. Writes the rollback does undo are left to it.
 */
export function assertNoReadOnlyEscapes(
  sqlText: string,
  { transactionControl = false }: { transactionControl?: boolean } = {},
): void {
  const word = findSqlServerWord(
    stripCommentsAndStrings(sqlText, "sqlserver"),
    readOnlyRules.sqlserver.statementWords.uncontained.filter(
      (w) => transactionControl || !TRANSACTION_CONTROL.includes(w)
    ),
  );

  if (word && TRANSACTION_CONTROL.includes(word)) {
    throw new Error(
      "Read-only mode: transaction control statements (COMMIT, ROLLBACK) are not allowed",
    );
  }
  if (word && (sqlServerDynamicSqlKeywords as readonly string[]).includes(word)) {
    throw new Error(
      `Read-only mode: dynamic SQL execution (${sqlServerDynamicSqlKeywords
        .map((k) => k.toUpperCase())
        .join(", ")}) is not allowed`,
    );
  }
  if (word) {
    throw new Error(`Read-only mode: ${word.toUpperCase()} is not allowed`);
  }
  if (hasBlockedCall(sqlText, "sqlserver", { callsOnly: true })) {
    throw new Error(
      `Read-only mode: pass-through data sources (${sqlServerPassThroughKeywords
        .map((k) => k.toUpperCase())
        .join(", ")}) are not allowed`,
    );
  }
  // The one statement form in the rules. Planning it uses up no value.
  if (transactionControl && hasBlockedCall(sqlText, "sqlserver")) {
    throw new Error("Read-only mode: NEXT VALUE FOR is not allowed");
  }
}

// Rules and standalone defaults are kept in sys.sql_modules like procedures:
// the text of the batch that created them is their definition.
const LEGACY_MODULE_DEFINITION = /^\s*create\s+(?:rule|default)\b/i;

/**
 * The attribution tag to append to a call's statements (see
 * utils/sql-comment.ts), or undefined when the call must be sent exactly as it
 * would be without one. That is a call that creates a module, whose body runs
 * to the end of the batch, so a trailing comment would be stored in the
 * definition; one that leaves a comment, string or quoted name open, which
 * the server rejects and a tag must not get the chance to change; and one
 * whose statements depend on whether block comments nest (they do here, but
 * the splitter ends one at the first terminator).
 *
 * `statements` is `sql` as splitSQLStatements divides it.
 */
export function taggableSqlComment(
  sql: string,
  statements: string[],
  sqlComment: string | undefined
): string | undefined {
  if (!sqlComment || statements.length === 0 || !isTaggable(sql, statements, "sqlserver")) {
    return undefined;
  }
  const definesLegacyModule = statements.some((statement) =>
    LEGACY_MODULE_DEFINITION.test(stripCommentsAndStrings(statement, "sqlserver"))
  );
  return definesLegacyModule ? undefined : sqlComment;
}

/**
 * Collect a request's informational messages (SET STATISTICS TIME/IO output,
 * PRINT, ...) as they arrive. Call before running the request; the returned
 * array fills in while it executes.
 */
export function collectInfoMessages(request: sql.Request): DatabaseMessage[] {
  const messages: DatabaseMessage[] = [];
  request.on(
    "info",
    (info: { message: string; number?: number; class?: number; lineNumber?: number }) => {
      messages.push({
        text: info.message,
        // SQL Server reports severity as a numeric class; info messages are < 10.
        severity: info.class !== undefined ? String(info.class) : undefined,
        code: info.number,
        line: info.lineNumber,
      });
    }
  );
  return messages;
}

/**
 * Run `run` on a request inside a transaction that is always rolled back, so
 * nothing the request does can persist. SQL Server has no READ ONLY
 * transaction mode; this is the engine-level backstop every read-only
 * execution path shares.
 *
 * A failed request has already aborted the transaction, so a rollback error
 * after one is expected noise and the request's own error is what surfaces.
 * After a *successful* request a rollback error means the writes may still be
 * live — that must surface, and does.
 *
 * Callers reject the constructs that could escape the transaction first; see
 * assertNoReadOnlyEscapes.
 */
export async function runRolledBack<T>(
  connection: sql.ConnectionPool,
  run: (request: sql.Request) => Promise<T>
): Promise<T> {
  const transaction = new sql.Transaction(connection);
  await transaction.begin();

  let requestFailed = false;
  try {
    return await run(new sql.Request(transaction));
  } catch (error) {
    requestFailed = true;
    throw error;
  } finally {
    try {
      await transaction.rollback();
    } catch (rollbackError) {
      if (!requestFailed) {
        throw new Error(
          `Read-only rollback failed — data may have been modified: ${(rollbackError as Error).message}`
        );
      }
    }
  }
}

/** What a node-mssql pool lends out, as far as cleanup needs it. */
interface PooledConnection {
  close(): void;
}

/**
 * The part of node-mssql's ConnectionPool used to pin one connection: `acquire`
 * and `release` are public pool methods the typings omit, and a Request reads
 * nothing from its parent beyond them, `config` and `connected`.
 */
interface PinnablePool {
  config: unknown;
  acquire(requester: unknown): Promise<PooledConnection>;
  release(connection: PooledConnection): void;
}

/**
 * Runs a writable batch on one pooled connection, and rolls back whatever
 * transaction it left open if it fails. node-mssql does not reset a connection
 * on release, so a batch that opens a transaction and then fails would hand
 * the next caller that transaction, with its uncommitted writes and locks.
 * Only a failed batch is cleaned up: one that handles its own errors (TRY/CATCH)
 * and commits keeps its behavior. If the cleanup itself fails, the connection
 * is closed so the pool drops it.
 */
export async function runOnOwnConnection<T>(
  pool: sql.ConnectionPool,
  run: (request: sql.Request) => Promise<T>
): Promise<T> {
  const pinnable = pool as unknown as PinnablePool;
  const connection = await pinnable.acquire(pool);
  const pinned = {
    config: pinnable.config,
    connected: true,
    acquire: (
      _requester: unknown,
      callback: (error: Error | null, connection: PooledConnection, config: unknown) => void
    ) => callback(null, connection, pinnable.config),
    release: () => {},
  } as unknown as sql.ConnectionPool;

  let discard = false;
  try {
    return await run(new sql.Request(pinned));
  } catch (error) {
    try {
      await new sql.Request(pinned).query("IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    if (discard) {
      connection.close();
    }
    pinnable.release(connection);
  }
}

/**
 * The message to report for a failed request. When a batch fails with its own
 * transaction open, SQL Server ends the call with error 266 ("Transaction count
 * after EXECUTE indicates a mismatching number of BEGIN and COMMIT statements"),
 * which hides the error that actually stopped the batch; node-mssql keeps that
 * one in `precedingErrors`.
 */
export function reportedErrorMessage(error: unknown): string {
  const failure = error as { number?: number; message?: string; precedingErrors?: { message?: string }[] };
  const first = failure?.precedingErrors?.[0]?.message;
  return failure?.number === 266 && first ? first : String(failure?.message ?? error);
}
