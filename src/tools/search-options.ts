// Shared with the Workbench. Keep this module free of server dependencies.
export const SEARCH_OBJECT_TYPES = ["schema", "table", "view", "column", "procedure", "function", "index"] as const;
export const SEARCH_DETAIL_LEVELS = ["names", "summary", "full"] as const;
export const SEARCH_DEFAULTS = { pattern: "%", detail_level: "names", limit: 100 } as const;
export const SEARCH_LIMIT = { min: 1, max: 1000 } as const;

/** Use the same effective filters in request history and the Workbench result tab. */
export function formatSearchObjectsCall(toolName: string, args: {
  object_type: typeof SEARCH_OBJECT_TYPES[number];
  pattern: string;
  detail_level: typeof SEARCH_DETAIL_LEVELS[number];
  schema?: string;
  table?: string;
  limit?: number;
}): string {
  const { object_type, pattern, detail_level, schema, table, limit = SEARCH_DEFAULTS.limit } = args;
  const parts = [`object_type=${object_type}`, `pattern=${pattern}`, `detail_level=${detail_level}`];
  if (schema) parts.push(`schema=${schema}`);
  if (table) parts.push(`table=${table}`);
  parts.push(`limit=${limit}`);
  return `${toolName}(${parts.join(", ")})`;
}
