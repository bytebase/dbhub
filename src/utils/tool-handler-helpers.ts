import { DATABASES } from "../connectors/databases.js";
import {
  isSqlConnectorType,
  type Connector,
  type ExecuteOptions,
  type SqlConnectorType,
  type SQLResultSet,
} from "../connectors/interface.js";
import type { ConnectorManager } from "../connectors/manager.js";
import { isGranted } from "../access/grants.js";
import type { Source } from "../config/live.js";
import type { ToolConfig } from "../types/config.js";
import { isSqlAllowed } from "./sql-access-policy.js";
import { readOnlyRules } from "./read-only-rules.js";
import { requestStore } from "../requests/index.js";
import { getClientIdentifier, getClientName, getPrincipalId } from "./client-identifier.js";
import { classifyConnectionError, type FailureStage } from "./error-classifier.js";
import { OmniError, withMySQLAnalysis } from "./omni-runtime.js";
import { isOmniDialect, mysqlDenialReason } from "./mysql-sql.js";
import { createToolErrorResponse, createToolSuccessResponse } from "./response-formatter.js";
import { postgresSyntaxError } from "./postgres-sql.js";
import { buildSqlComment, percentEncode, removeSqlComment } from "./sql-comment.js";

/** Check the whole batch and derive the driver's read-only flag from the same policy. */
export function checkedSqlOptions(
  tool: ToolConfig,
  sql: string,
  dialect: SqlConnectorType,
  attribution: ToolAttribution
): ExecuteOptions {
  const readonly = tool.readonly === true;
  if (!isSqlAllowed(sql, dialect, readonly)) {
    throw new ToolError(readonlyViolationMessage(tool, sql, dialect), "READONLY_VIOLATION");
  }
  return { readonly, maxRows: tool.max_rows, ...attribution };
}

function readonlyViolationMessage(tool: ToolConfig, sql: string, dialect: SqlConnectorType): string {
  const builtin = tool.name === "execute_sql";
  const prefix = builtin
    ? "Read-only mode is enabled"
    : `Tool '${tool.name}' cannot execute in readonly mode for source '${tool.source}'`;
  if (isOmniDialect(dialect)) return `${prefix}. ${mysqlDenialReason(sql, dialect)}`;

  // A syntax error should tell the caller what to correct.
  const syntaxError = dialect === "postgres" && postgresSyntaxError(sql);
  if (syntaxError) {
    const subject = builtin ? ", and this SQL" : ". Its statement";
    return `${prefix}${subject} could not be parsed as PostgreSQL, so it was not run: ${syntaxError}`;
  }
  const allowed = builtin ? "the following" : "read-only";
  return `${prefix}. Only ${allowed} SQL operations are allowed: ${readOnlyRules[dialect].keywords.join(", ")}`;
}

/** One entry per statement. Only include truncated when the row cap cut off rows. */
export function toStatementsPayload(resultSets: SQLResultSet[]) {
  return resultSets.map(({ sql, rows, rowCount, truncated }) => ({
    sql,
    rows,
    count: rowCount,
    ...(truncated ? { truncated: true } : {}),
  }));
}

/**
 * The SQL dialect of the connector a SQL tool is running on. The loader keeps
 * SQL tools off document sources, so the refusal is a backstop.
 */
export function requireSqlDialect(source: Source): SqlConnectorType {
  if (!isSqlConnectorType(source.type)) {
    throw new ToolError(
      `Source '${source.config.id}' is ${DATABASES[source.type].name}, which does not run SQL. Use the execute_command tool.`,
      "UNSUPPORTED"
    );
  }
  return source.type;
}

/** Failures diagnosed by the tool bypass driver error classification. */
export class ToolError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "ToolError";
  }
}

export type ToolResponse = ReturnType<typeof createToolSuccessResponse> & { isError?: boolean };

/** A reload replaces changed objects, so a call can check its binding by identity. */
export interface ToolBinding<T extends ToolConfig = ToolConfig> {
  /** The exposed name may include a source suffix absent from tool.name. */
  name: string;
  manager: Pick<ConnectorManager, "configIfLive" | "connect">;
  source: Source;
  tool: T;
  /** The tool mode shown in the Workbench, independent of the statement it ran. */
  readonly: boolean;
}

interface ToolAttribution {
  toolName: string;
  sqlComment: string;
}

interface ToolRequest {
  binding: ToolBinding;
  /** SQL or the safe description shown in the request trace. */
  sql: string;
  extra: unknown;
  /** Customize unclassified errors, optionally overriding the trace as well. */
  describeError?: (error: Error) => { message: string; code: string; tracked?: string };
  /** Redact driver messages even when a connection or access error is recognized. */
  traceError?: (error: unknown) => string;
}

interface ToolContext {
  connect: () => Promise<Connector>;
  sourceId: string;
  principal?: string;
  attribution: ToolAttribution;
}

interface Failure {
  code: string;
  message: string;
  tracked: string;
  details?: { source_id: string };
}

function describeFailure(request: ToolRequest, stage: FailureStage, thrown: unknown, sqlComment: string): Failure {
  // Drivers can echo the tagged statement. Keep the original error (even a frozen one) intact.
  let error = thrown;
  let message = "Unknown error";
  if (thrown && typeof thrown === "object" && "message" in thrown && typeof thrown.message === "string") {
    message = removeSqlComment(thrown.message, sqlComment);
    if (message !== thrown.message) error = Object.create(thrown, { message: { value: message } });
  }
  if (thrown instanceof ToolError || thrown instanceof OmniError) {
    return { code: thrown.code, message, tracked: message };
  }

  const tracked = request.traceError?.(error) ?? message;
  const { config: { id }, type } = request.binding.source;
  const connection = classifyConnectionError(error, type, id, stage);
  if (connection) return { ...connection, tracked, details: { source_id: id } };

  const described = request.describeError?.(error instanceof Error ? error : new Error(message));
  return { code: "EXECUTION_ERROR", message, tracked, ...described };
}

/** Validate the binding before running the body and again as the lazy connection settles. */
export async function runToolRequest(
  request: ToolRequest,
  body: (context: ToolContext) => Promise<unknown>
): Promise<ToolResponse> {
  const start = Date.now();
  const { binding, sql, extra } = request;
  const { name, manager, source, tool } = binding;
  const sourceId = source.config.id;
  const principal = getPrincipalId(extra);
  const sqlComment = buildSqlComment({ action: name, client: getClientName(extra), principal });
  let stage: FailureStage = "connecting";
  let failure: Failure | undefined;

  function assertUnchanged() {
    const live = manager.configIfLive;
    if (
      live?.sources.get(sourceId) !== source ||
      live.tools.getToolConfig(sourceId, tool.name) !== tool ||
      (principal !== undefined && !isGranted(live.access, principal, sourceId, tool.name))
    ) {
      throw new ToolError(
        `Tool '${name}' or its source '${sourceId}' was changed by a configuration reload before this call ran, ` +
          "so it was not run. Retry the call.",
        "CONFIG_CHANGED"
      );
    }
  }

  async function connect() {
    try {
      await manager.connect(source);
    } finally {
      // A revoked call must report CONFIG_CHANGED even if the connection failed.
      assertUnchanged();
    }
    const connector = source.connection?.connector;
    if (!connector) throw new Error(`Source '${sourceId}' is not connected`);
    // SQL policy and plan validation use the configured dialect before connecting.
    if (isSqlConnectorType(source.type) && connector.id !== source.type) {
      throw new ToolError(`Unexpected connector for source '${sourceId}'`, "CONFIG_CHANGED");
    }
    // After handoff a lost connection may mean a write already took effect.
    stage = "running";
    return connector;
  }

  try {
    assertUnchanged();
    const run = () => body({ connect, sourceId, principal, attribution: { toolName: name, sqlComment } });
    const data = isOmniDialect(source.type) ? await withMySQLAnalysis(tool.max_rows, run) : await run();
    return createToolSuccessResponse(data);
  } catch (error) {
    failure = describeFailure(request, stage, error, sqlComment);
    return createToolErrorResponse(failure.message, failure.code, failure.details);
  } finally {
    const durationMs = Date.now() - start;
    requestStore.add({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      sourceId,
      sourceType: source.type,
      toolName: name,
      readonly: binding.readonly,
      sql,
      durationMs,
      client: getClientIdentifier(extra),
      principal,
      success: !failure,
      error: failure?.tracked,
    });
    // Log full identifiers and the outcome only. SQL and driver messages can contain data.
    if (principal !== undefined) {
      console.error(
        `access principal=${percentEncode(principal)} source=${percentEncode(sourceId)} tool=${percentEncode(tool.name)} ` +
          `outcome=${failure?.code ?? "ok"} duration_ms=${durationMs}`
      );
    }
  }
}
