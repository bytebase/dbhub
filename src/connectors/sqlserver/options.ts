import type { SourceConfig } from "../../types/config.js";
import { sqlServerAuth } from "./auth.js";

export const SQLSERVER_FIELDS = ["instanceName", "authentication", "domain", "applicationIntent"] as const;

/** Resolve TOML and DSN settings before loading credentials, including for lazy sources. */
export function sqlServerOptions(
  query?: Map<string, string[]>,
  fields: Pick<SourceConfig, (typeof SQLSERVER_FIELDS)[number]> = {},
) {
  const auth = sqlServerAuth(query, fields);
  const instances = query?.get("instanceName") ?? [];
  if (instances.length > 1) throw new Error("Specify instanceName only once.");
  const instanceName = fields.instanceName ?? instances[0];
  if (instanceName !== undefined && (typeof instanceName !== "string" || !instanceName.trim())) {
    throw new Error("Invalid instanceName. Specify a non-empty string.");
  }
  const intents = query?.get("applicationIntent") ?? [];
  if (intents.length > 1) throw new Error("Invalid applicationIntent. Specify exactly one value: ReadOnly, ReadWrite");
  const value = fields.applicationIntent ?? intents[0];
  if (value === undefined) return { auth, instanceName, readOnlyIntent: undefined };
  const intent = typeof value === "string" ? value.toLowerCase() : undefined;
  if (intent !== "readonly" && intent !== "readwrite") {
    if (fields.applicationIntent !== undefined) {
      throw new Error(`invalid applicationIntent '${value}'. Valid values: ReadOnly, ReadWrite`);
    }
    throw new Error("Invalid applicationIntent. Valid values: ReadOnly, ReadWrite");
  }
  return { auth, instanceName, readOnlyIntent: intent === "readonly" };
}
