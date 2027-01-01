import sql, { ISqlType } from "mssql";
import type { DatabaseMessage } from "../interface.js";
import { stripCommentsAndStrings } from "../../utils/sql-parser.js";
import { findSqlServerWord, hasBlockedCall } from "../../utils/allowed-keywords.js";
import {
  sqlServerStatementWords,
  sqlServerDynamicSqlKeywords,
  sqlServerPassThroughKeywords,
} from "../../utils/read-only-rules.js";

/** Keep ASCII on VARCHAR for index seeks. Other text may be lost in the database code page. */
function textType(value: string): typeof sql.VarChar | typeof sql.NVarChar {
  return /[^\x00-\x7f]/.test(value) ? sql.NVarChar : sql.VarChar;
}

function numberType(value: number): typeof sql.Int | typeof sql.BigInt | typeof sql.Float {
  if (!Number.isInteger(value)) return sql.Float;
  return value >= -2147483648 && value <= 2147483647 ? sql.Int : sql.BigInt;
}

/**
 * Check if a SQL Server type is DECIMAL, NUMERIC, or MONEY
 * These types can lose precision when converted through JavaScript Number
 */
export function isPrecisionSensitiveType(type: ISqlType | undefined): boolean {
  if (!type) return false;
  const typeName = type.toString().toUpperCase();
  return typeName.includes('DECIMAL') || typeName.includes('NUMERIC') || typeName === 'MONEY';
}

/**
 * Get the SQL Server type for a value, preserving precision for DECIMAL/NUMERIC/MONEY
 * JavaScript Number loses precision for values > 2^53, so we return as string for these types
 */
export function getSqlTypeForValue(
  value: unknown,
  type: ISqlType | undefined
): [ISqlType, unknown] {
  if (typeof value === "number") {
    if (isPrecisionSensitiveType(type)) {
      // Preserve precision by returning as string
      // JavaScript Number loses precision for values > 2^53
      const stringValue = String(value);
      return [sql.NVarChar, stringValue];
    }
    // Regular number - use existing logic
    return [numberType(value), value];
  }
  if (typeof value === "boolean") {
    return [sql.Bit, value];
  }
  if (value == null) {
    return [sql.VarChar, value];
  }
  // For strings and other types, use existing logic
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return [textType(text), text];
}

/**
 * Bind positional parameters as @p1, @p2, ... inferring the SQL Server type
 * from each JavaScript value. Shared by every execution path so they cannot
 * drift in how a given value is typed.
 *
 * Works for `batch` as well as `query`: node-mssql prepends the matching
 * DECLARE/SET statements when the request is a batch.
 */
export function bindParameters(request: sql.Request, parameters?: unknown[]): void {
  parameters?.forEach((value, index) => {
    const name = `p${index + 1}`;
    // Get the SQL Server type for this value, preserving precision for DECIMAL/NUMERIC/MONEY
    const [sqlType, sqlValue] = getSqlTypeForValue(value, request.parameters?.p1?.type);
    request.input(name, sqlType, sqlValue);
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
 * All come from read-only-rules.ts, which the classifier reads too, so the
 * two cannot drift apart. Writes the rollback does undo are left to it.
 */
export function assertNoReadOnlyEscapes(
  sqlText: string,
  { transactionControl = false }: { transactionControl?: boolean } = {},
): void {
  const word = findSqlServerWord(
    stripCommentsAndStrings(sqlText, "sqlserver"),
    sqlServerStatementWords.uncontained.filter(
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
