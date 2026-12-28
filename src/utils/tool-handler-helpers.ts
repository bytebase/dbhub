/**
 * Tool Handler Helpers
 * Shared utilities for MCP tool handlers to reduce boilerplate
 */

import {
  isSqlConnectorType,
  type Connector,
  type SqlConnectorType,
  type SQLResultSet,
} from "../connectors/interface.js";
import type { ConnectorManager } from "../connectors/manager.js";
import { isGranted } from "../access/grants.js";
import type { Source } from "../config/live.js";
import type { ToolConfig } from "../types/config.js";
import { readOnlyRules } from "./read-only-rules.js";
import { requestStore } from "../requests/index.js";
import { getClientIdentifier, getClientName, getPrincipalId } from "./client-identifier.js";
import { classifyConnectionError, type FailureStage } from "./error-classifier.js";
import { OmniError } from "./omni-runtime.js";
import { isOmniDialect, mysqlDenialReason } from "./mysql-sql.js";
import { createToolErrorResponse, createToolSuccessResponse } from "./response-formatter.js";
import { postgresSyntaxError } from "./postgres-sql.js";
import { buildSqlComment, percentEncode, removeSqlComment } from "./sql-comment.js";

/**
 * Request metadata for tracking
 */
export interface RequestMetadata {
  sourceId: string;
  toolName: string;
  sql: string;
}

/**
 * Shapes a connector's per-statement result sets into the tool response's
 * `statements` field. Shared by execute_sql and custom tools so their output
 * contracts can't silently diverge (e.g. one gaining a field the other doesn't).
 */
export function toStatementsPayload(
  resultSets: SQLResultSet[]
): Array<{ sql?: string; rows: any[]; count: number; truncated?: boolean }> {
  return resultSets.map((set) => ({
    sql: set.sql,
    rows: set.rows,
    count: set.rowCount,
    // Only present when a max_rows cap actually cut off rows, so consumers
    // can tell a capped result from a table with exactly max_rows rows
    // (and complete results don't pay the extra tokens).
    ...(set.truncated ? { truncated: true } : {}),
  }));
}

/**
 * For a read-only denial: the parser's error when the SQL was refused because
 * it could not be read, rather than because it writes. PostgreSQL only. Without it a
 * typo reads as a blocked write and gives the caller nothing to correct.
 */
export function unparsedSQLReason(sql: string, connectorType: SqlConnectorType): string | null {
  return connectorType === "postgres" ? postgresSyntaxError(sql) : null;
}

/**
 * Create a readonly violation error message
 * @param toolName Tool name for error message
 * @param sourceId Source ID for error message
 * @param connectorType Database connector type
 * @param statement The tool's SQL, to say so when it was refused as unparseable
 * @returns Formatted error message
 */
export function createReadonlyViolationMessage(
  toolName: string,
  sourceId: string,
  connectorType: SqlConnectorType,
  statement?: string
): string {
  const prefix = `Tool '${toolName}' cannot execute in readonly mode for source '${sourceId}'.`;
  if (isOmniDialect(connectorType)) return `${prefix} ${mysqlDenialReason(statement, connectorType)}`;
  const unparsed = statement === undefined ? null : unparsedSQLReason(statement, connectorType);
  if (unparsed) {
    return `${prefix} Its statement could not be parsed as PostgreSQL, so it was not run: ${unparsed}`;
  }
  return `${prefix} Only read-only SQL operations are allowed: ${readOnlyRules[connectorType].keywords.join(", ")}`;
}

/**
 * Track a tool request in the request store
 * @param metadata Request metadata (sourceId, toolName, sql)
 * @param startTime Request start timestamp
 * @param extra MCP extra context for client identification
 * @param success Whether the request succeeded
 * @param error Optional error message
 */
export function trackToolRequest(
  metadata: RequestMetadata,
  startTime: number,
  extra: any,
  success: boolean,
  error?: string
): void {
  requestStore.add({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    sourceId: metadata.sourceId,
    toolName: metadata.toolName,
    sql: metadata.sql,
    durationMs: Date.now() - startTime,
    client: getClientIdentifier(extra),
    principal: getPrincipalId(extra),
    success,
    error,
  });
}

/**
 * If `error` is a recognized connection/access failure for the source, return
 * its message and code; otherwise return null so the caller falls back to its
 * generic error handling.
 */
function tryClassifyConnectionError(
  error: unknown,
  source: Source,
  stage: FailureStage
): { message: string; code: string } | null {
  const { id, type } = source.config;
  return type ? classifyConnectionError(error, type, id, stage) : null;
}

/**
 * The SQL dialect of the connector a SQL tool is running on. The loader keeps
 * SQL tools off document sources, so the refusal is a backstop.
 */
export function requireSqlDialect(connector: Connector): SqlConnectorType {
  if (!isSqlConnectorType(connector.id)) {
    throw new ToolError(
      `Source '${connector.getId()}' is ${connector.name}, which does not run SQL. Use the execute_command tool.`,
      "UNSUPPORTED"
    );
  }
  return connector.id;
}

/**
 * A failure a tool reports itself — invalid input, a read-only violation, an
 * unsupported database. Thrown from a runToolRequest body, it is returned to
 * the client under `code` as-is, skipping connection-error classification.
 */
export class ToolError extends Error {
  readonly code: string;

  constructor(message: string, code: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

/**
 * The error with the call's statement tag taken out of its message (see
 * removeSqlComment), so that neither the response nor the request trace, nor
 * anything a tool derives from the message, shows text the caller did not send.
 */
function withoutSqlComment(error: unknown, sqlComment: string): unknown {
  if (!(error instanceof Error)) {
    return error;
  }
  const message = removeSqlComment(error.message, sqlComment);
  if (message === error.message) {
    return error;
  }
  try {
    error.message = message;
    return error;
  } catch {
    // A frozen error, or one whose message is read-only: same error, new message.
    return Object.create(error, { message: { value: message } });
  }
}

/**
 * What every tool handler returns: the JSON envelope as text content, flagged
 * `isError` when the call failed.
 */
export type ToolResponse = ReturnType<typeof createToolSuccessResponse> & { isError?: boolean };

/**
 * What a tool's handler is bound to when its definition is built: the objects
 * one configuration holds for the tool and its source, and the name the tool
 * is exposed under there. A reload that edits or removes either one replaces
 * the object, which is how a call finds out that it was overtaken.
 */
export interface ToolBinding<T extends ToolConfig = ToolConfig> {
  /** The name the tool is registered under, which request tracking records. */
  name: string;
  manager: Pick<ConnectorManager, "configIfLive" | "connect">;
  source: Source;
  tool: T;
}

/**
 * What runToolRequest needs to know about a tool call besides its body.
 */
export interface ToolRequest {
  /** The tool being called and the source it runs on */
  binding: ToolBinding;
  /** SQL, or a description of the request, shown in the request trace */
  sql: string;
  /** MCP extra context, for client identification */
  extra: any;
  /**
   * Shape the response for an error that is neither a ToolError nor a
   * connection failure. Defaults to the raw message under EXECUTION_ERROR.
   * `tracked` overrides the message recorded in the request trace (the raw
   * error message otherwise).
   */
  describeError?: (error: unknown) => { message: string; code: string; tracked?: string };
  /**
   * What the request trace records for an error the tool did not raise
   * itself, in place of its raw message. Applied on every such path,
   * including the early return for a classified connection or access failure,
   * so a tool whose driver errors can quote the request (MongoDB) keeps that
   * out of the trace whichever way the error is reported.
   */
  traceError?: (error: unknown) => string;
}

/** What a handler passes to executeSQL so the database can attribute the call. */
export interface ToolAttribution {
  toolName: string;
  sqlComment: string;
}

/**
 * The shell every tool handler shares: check that the call still belongs to
 * the live configuration, connect to the source (lazily), run the tool, shape
 * the response, classify connection failures, and record the request —
 * whatever the outcome — in the request trace.
 *
 * A call runs under the tool and source it was dispatched with, or is refused
 * with CONFIG_CHANGED. Its arguments were parsed against that tool's schema,
 * so running them under edited settings could silently substitute a default.
 * The check is made before the body runs, so a call to a tool that a reload
 * removed opens no connection and runs no init_script, and again in the step
 * that hands the body its connector, which is where a call is cleared to
 * proceed. A reload after that does not recall the call.
 *
 * A call by a named principal is checked against its grant in the same
 * places, and refused with the same error: a tool the caller lost reads
 * exactly like a tool a reload removed. A principal is only ever handed a
 * tool it is granted, so the refusal means a reload revoked it meanwhile.
 *
 * Such a call is also attributed to the principal, whose ID DBHub verified:
 * in the statement tag, in the request trace, and in one line on stderr when
 * the call ends. That line holds the principal, the source, the tool as
 * `[[iam]]` names it, the outcome (`ok` or the error code) and the duration,
 * and nothing of the request or of an error message: those can hold data,
 * and stderr is often shipped elsewhere.
 *
 * The body gets `connect` rather than a connector so it can validate its input
 * before a (possibly lazy) connection is opened. It returns the response data
 * on success and throws on failure: a ToolError for a failure it diagnosed
 * itself, anything else for the error handling described on ToolRequest.
 * `attribution` is spread into the options of each executeSQL call it makes.
 */
export async function runToolRequest<T>(
  request: ToolRequest,
  body: (
    connect: () => Promise<Connector>,
    sourceId: string,
    attribution: ToolAttribution
  ) => Promise<T>
): Promise<ToolResponse> {
  const startTime = Date.now();
  const { name, manager, source, tool } = request.binding;
  const sourceId = source.config.id;
  const principal = getPrincipalId(request.extra);
  const attribution: ToolAttribution = {
    toolName: name,
    sqlComment: buildSqlComment({ action: name, client: getClientName(request.extra), principal }),
  };
  // "ok", or the code of the error the call is answered with.
  let outcome = "ok";
  let errorMessage: string | undefined;
  // "running" from the moment the body holds a connector: a connection lost
  // after that can be lost after the database did what it was sent.
  let stage: FailureStage = "connecting";

  const assertUnchanged = (): void => {
    const live = manager.configIfLive;
    if (
      live?.sources.get(sourceId) !== source ||
      !live.tools.getEnabledToolConfigs(sourceId).includes(tool) ||
      (principal !== undefined && !isGranted(live.access, principal, sourceId, tool.name))
    ) {
      throw new ToolError(
        `Tool '${name}' or its source '${sourceId}' was changed by a configuration reload before this call ran, ` +
          "so it was not run. Retry the call.",
        "CONFIG_CHANGED"
      );
    }
  };

  try {
    assertUnchanged();
    const data = await body(
      async () => {
        try {
          // Connects this call's source object, not whichever source now has its id.
          await manager.connect(source);
        } catch (error) {
          // A connect overtaken by a reload ends however it ends; say what happened.
          assertUnchanged();
          throw error;
        }
        // Checked in the step that returns the connector, with nothing awaited between.
        assertUnchanged();
        const connector = source.connection?.connector;
        if (!connector) {
          throw new Error(`Source '${sourceId}' is not connected`);
        }
        stage = "running";
        return connector;
      },
      sourceId,
      attribution
    );
    return createToolSuccessResponse(data);
  } catch (thrown) {
    // Drivers echo the SQL they were sent, tag included.
    const error = withoutSqlComment(thrown, attribution.sqlComment);
    errorMessage = (error as Error).message;

    if (error instanceof ToolError || error instanceof OmniError) {
      outcome = error.code;
      return createToolErrorResponse(error.message, error.code);
    }

    if (request.traceError) {
      errorMessage = request.traceError(error);
    }

    // A connection/access failure is not a problem with the request itself —
    // classify and return it cleanly, ahead of any tool-specific shaping.
    const classified = tryClassifyConnectionError(error, source, stage);
    if (classified) {
      outcome = classified.code;
      return createToolErrorResponse(classified.message, classified.code, { source_id: sourceId });
    }

    const described = request.describeError?.(error) ?? {
      message: (error as Error).message,
      code: "EXECUTION_ERROR",
    };
    outcome = described.code;
    errorMessage = described.tracked ?? errorMessage;
    return createToolErrorResponse(described.message, described.code);
  } finally {
    trackToolRequest(
      { sourceId, toolName: name, sql: request.sql },
      startTime,
      request.extra,
      outcome === "ok",
      errorMessage
    );
    if (principal !== undefined) {
      // Whole values, unlike the statement tag: two source IDs can differ only
      // after their 64th character, and this line is what outlives the trace.
      console.error(
        `access principal=${percentEncode(principal)} source=${percentEncode(sourceId)} tool=${percentEncode(tool.name)} ` +
          `outcome=${outcome} duration_ms=${Date.now() - startTime}`
      );
    }
  }
}
