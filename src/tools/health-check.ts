import { z } from "zod";
import { runToolRequest, ToolError, type ToolBinding } from "../utils/tool-handler-helpers.js";

export const healthCheckInputSchema = z.object({});

export function createHealthCheckToolHandler(binding: ToolBinding) {
  return (_args: unknown, extra: unknown) =>
    runToolRequest({ binding, sql: "", extra }, async ({ connect, sourceId }) => {
      const connector = await connect();
      if (!connector.getHealthCheck) {
        throw new ToolError(`health_check is not supported for '${connector.id}' sources yet`, "UNSUPPORTED");
      }
      const { connections, buffer_cache, notes } = await connector.getHealthCheck();
      return { source_id: sourceId, connections, buffer_cache, notes: notes?.length ? notes : undefined };
    });
}
