import { isCommandConnector, isCommandConnectorType } from "../connectors/interface.js";
import { CommandInputError } from "../utils/mongodb-command-policy.js";
import { policyFromReadonly } from "../utils/sql-access-policy.js";
import type { ExecuteCommandToolConfig } from "../types/config.js";
import { BUILTIN_TOOL_EXECUTE_COMMAND } from "./builtin-tools.js";
import { COMMAND_ENGINES } from "./command-engines.js";
import { runToolRequest, ToolError, type ToolBinding } from "../utils/tool-handler-helpers.js";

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
 * Create an execute_command tool handler
 * @param binding - The tool and the source this handler is bound to
 * @returns A handler function bound to that tool and source
 */
export function createExecuteCommandToolHandler(binding: ToolBinding<ExecuteCommandToolConfig>) {
  const toolConfig = binding.tool;
  // The engine comes from the source's configured type, not its connector:
  // the trace description and the input check run before a (possibly lazy)
  // connection is opened.
  const source = binding.source.config;
  const engine = isCommandConnectorType(source.type) ? COMMAND_ENGINES[source.type] : undefined;

  return async (args: any, extra: any) => {
    return runToolRequest(
      {
        binding,
        sql: engine?.describe(args, source.database) ?? BUILTIN_TOOL_EXECUTE_COMMAND,
        extra,
        traceError: engine?.traceError,
      },
      async (connect, effectiveSourceId) => {
        // The loader keeps this tool off SQL sources, so this is a backstop.
        // Refused before connecting: opening a lazy source runs its init_script.
        if (!engine) {
          throw new ToolError(
            `Source '${source.id}' is ${source.type ?? "not configured"}, which has no execute_command tool. Use execute_sql.`,
            "UNSUPPORTED"
          );
        }

        // Refused in every mode, before a (possibly lazy) connection is opened.
        await asToolInput(() => engine.assertRunnable(args));

        const connector = await connect();
        if (!isCommandConnector(connector)) {
          throw new ToolError(
            `Source '${connector.getId()}' is ${connector.name}, which has no execute_command tool. Use execute_sql.`,
            "UNSUPPORTED"
          );
        }

        // The same access policy execute_sql compiles from `readonly`; only
        // the classifier is the engine's own. Nothing in the engine backs this
        // up, so a command DBHub does not know is denied, not guessed at.
        // An engine with no write mode is read-only whatever the setting says.
        const policy = policyFromReadonly(engine.hasWriteMode ? toolConfig.readonly : true);
        if (policy[engine.classify(args)] === "deny") {
          throw new ToolError(engine.denyMessage(args), "READONLY_VIOLATION");
        }

        const payload = await asToolInput(() => engine.run(connector, args, { maxRows: toolConfig.max_rows }));
        return { ...payload, source_id: effectiveSourceId };
      }
    );
  };
}
