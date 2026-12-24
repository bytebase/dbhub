import { z } from "zod";
import { ConnectorManager } from "../connectors/manager.js";
import { isDocumentConnector } from "../connectors/interface.js";
import {
  assertRunnableCommand,
  classifyCommand,
  commandName,
  CommandInputError,
  describeCommand,
  MONGODB_READ_COMMANDS,
  traceSafeErrorMessage,
} from "../utils/mongodb-command-policy.js";
import { policyFromReadonly } from "../utils/sql-access-policy.js";
import { getToolRegistry } from "./registry.js";
import { BUILTIN_TOOL_EXECUTE_COMMAND } from "./builtin-tools.js";
import { resolveTrackedToolName, runToolRequest, ToolError } from "../utils/tool-handler-helpers.js";

// Schema for execute_command tool. The raw shape stays exported for consumers
// that iterate fields (zodToParameters); see execute-sql.ts.
export const executeCommandSchema = {
  command: z
    .record(z.string(), z.unknown())
    .describe(
      'One MongoDB database command, as the document runCommand takes. Its first key names the command, e.g. {"find": "orders", "filter": {"status": "open"}, "limit": 20}'
    ),
  database: z
    .string()
    .optional()
    .describe('Database to run the command against. Defaults to the one in the connection string; "admin" for server-wide commands'),
};

export const executeCommandInputSchema = z.object(executeCommandSchema);

/** The database the source's connection string names, for the request trace. */
function configuredDatabase(sourceId: string | undefined): string | undefined {
  try {
    return ConnectorManager.getSourceConfig(sourceId)?.database;
  } catch {
    return undefined;
  }
}

/** Report input the tool refuses as INVALID_INPUT. */
async function asToolInput<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CommandInputError) {
      throw new ToolError(error.message, "INVALID_INPUT");
    }
    throw error;
  }
}

/**
 * Create an execute_command tool handler for a specific source
 * @param sourceId - The source ID this handler is bound to (undefined for single-source mode)
 * @returns A handler function bound to the specified source
 */
export function createExecuteCommandToolHandler(sourceId?: string) {
  return async (args: any, extra: any) => {
    const { command, database } = args as { command: Record<string, unknown>; database?: string };

    return runToolRequest(
      {
        sourceId,
        toolName: resolveTrackedToolName(sourceId, BUILTIN_TOOL_EXECUTE_COMMAND),
        // Name and target only, never the document: a createUser carries a
        // password and an insert the documents themselves.
        sql: describeCommand(command, database ?? configuredDatabase(sourceId)),
        extra,
        // The caller gets the server's message; the trace gets its code only,
        // because the message can quote the document it failed on.
        describeError: (error) => ({
          message: (error as Error).message,
          code: "EXECUTION_ERROR",
          tracked: traceSafeErrorMessage(error),
        }),
      },
      async (connect, effectiveSourceId) => {
        // Refused in every mode, before a (possibly lazy) connection is opened.
        await asToolInput(() => assertRunnableCommand(command));

        const connector = await connect();
        if (!isDocumentConnector(connector)) {
          throw new ToolError(
            `Source '${connector.getId()}' is ${connector.name}, which has no execute_command tool. Use execute_sql.`,
            "UNSUPPORTED"
          );
        }

        // Tool is already registered, so it's enabled
        const toolConfig = getToolRegistry().getBuiltinToolConfig(BUILTIN_TOOL_EXECUTE_COMMAND, connector.getId());

        // The same access policy execute_sql compiles from `readonly`; only
        // the classifier is MongoDB's own. Nothing in the engine backs this
        // up, so a command DBHub does not know is denied, not guessed at.
        const policy = policyFromReadonly(toolConfig?.readonly);
        if (policy[classifyCommand(command)] === "deny") {
          // A read command is refused for what it carries, so say what.
          const carriesWrite = MONGODB_READ_COMMANDS.includes(commandName(command));
          throw new ToolError(
            `Read-only mode is enabled. Only these commands are allowed: ${MONGODB_READ_COMMANDS.join(", ")}` +
              (carriesWrite
                ? ". They may not write ($out, $merge), run server-side JavaScript ($where, $function, $accumulator), or explain a command that is not on the list."
                : "."),
            "READONLY_VIOLATION"
          );
        }

        const result = await asToolInput(() =>
          connector.executeCommand(command, { maxRows: toolConfig?.max_rows, database })
        );

        // One command, so one result: the payload is flat, as explain_sql's is.
        return {
          rows: result.rows,
          count: result.rowCount,
          ...(result.truncated ? { truncated: true } : {}),
          source_id: effectiveSourceId,
        };
      }
    );
  };
}
