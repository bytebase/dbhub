import { DATABASES } from "../connectors/databases.js";
import { CommandInputError, isCommandConnector, isCommandConnectorType } from "../connectors/interface.js";
import type { BuiltinToolConfig } from "../types/config.js";
import { runToolRequest, ToolError, type ToolBinding, type ToolResponse } from "../utils/tool-handler-helpers.js";
import { COMMAND_ENGINES, isCommandReadOnly, type Command } from "./command-engines.js";

function unsupported(id: string, type = "not configured"): never {
  throw new ToolError(`Source '${id}' is ${type}, which has no execute_command tool. Use execute_sql.`, "UNSUPPORTED");
}

export function createExecuteCommandToolHandler(binding: ToolBinding<BuiltinToolConfig>) {
  const { tool, source: { config, type } } = binding;
  const engine = isCommandConnectorType(type) ? COMMAND_ENGINES[type] : undefined;

  return ({ command, database }: { command: Command; database?: string }, extra: unknown): Promise<ToolResponse> => {
    // Trace only the command name and target. Server errors can echo the whole request.
    const sql = engine?.describe(command, database ?? config.database) ?? tool.name;
    return runToolRequest({ binding, sql, extra, traceError: engine?.traceError }, async ({ connect, sourceId }) => {
      // Opening a lazy connection may run an init script. Reject unsupported inputs first.
      if (!engine) unsupported(sourceId, type);
      try {
        const cls = engine.classify(command);
        const connector = await connect();
        if (!isCommandConnector(connector)) unsupported(connector.sourceId, DATABASES[connector.id].name);

        if (isCommandReadOnly(engine, tool.readonly) && cls !== "read") {
          throw new ToolError(engine.denyMessage(command), "READONLY_VIOLATION");
        }

        const result = await connector.executeCommand(command, { maxRows: tool.max_rows, database });
        return {
          ...engine.payload(result),
          ...(result.truncated ? { truncated: true } : {}),
          source_id: sourceId,
        };
      } catch (error) {
        if (error instanceof CommandInputError) throw new ToolError(error.message, "INVALID_INPUT");
        throw error;
      }
    });
  };
}
