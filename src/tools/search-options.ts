// Shared with the Workbench. Keep this module free of server dependencies.
export const SEARCH_OBJECT_TYPES = ["schema", "table", "view", "column", "procedure", "function", "index"] as const;
export const SEARCH_DETAIL_LEVELS = ["names", "summary", "full"] as const;
export const SEARCH_DEFAULTS = { pattern: "%", detail_level: "names", limit: 100 } as const;
export const SEARCH_LIMIT = { min: 1, max: 1000 } as const;
