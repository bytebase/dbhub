import type { Response } from "express";
import type { Config } from "../config/live.js";
import { getDatabaseTypeFromDSN } from "../utils/dsn-obfuscate.js";
import { DUCKDB_DSN_PREFIX, redactDuckdbTarget } from "../utils/duckdb-dsn.js";
import { getToolsForSource } from "../utils/tool-metadata.js";
import type { SourceConfig } from "../types/config.js";
import type { components } from "./openapi.js";

type DataSource = components["schemas"]["DataSource"];
type SSHTunnel = components["schemas"]["SSHTunnel"];
type ErrorResponse = components["schemas"]["Error"];

/**
 * Transform a SourceConfig into an API DataSource response
 * Excludes sensitive fields like passwords and SSH credentials
 */
function transformSourceConfig(source: Readonly<SourceConfig>, config: Config): DataSource {
  const type = source.type ?? (source.dsn ? getDatabaseTypeFromDSN(source.dsn) : undefined);
  if (!type) {
    throw new Error(`Source ${source.id} is missing required type field`);
  }

  // `tools` is added last so it stays the final key of the response
  const dataSource: Omit<DataSource, "tools"> = {
    id: source.id,
    type,
  };

  // Add description if present
  if (source.description) {
    dataSource.description = source.description;
  }

  // Add connection details (excluding password)
  if (source.host) {
    dataSource.host = source.host;
  }
  if (source.port !== undefined) {
    dataSource.port = source.port;
  }
  if (source.database) {
    // A DuckDB remote target can carry credentials of its own (a signed URL,
    // a connection string's password).
    dataSource.database =
      type === "duckdb" || source.dsn?.startsWith(DUCKDB_DSN_PREFIX)
        ? redactDuckdbTarget(source.database)
        : source.database;
  }
  if (source.user) {
    dataSource.user = source.user;
  }

  // Add SSH tunnel configuration (excluding credentials)
  if (source.ssh_host) {
    const sshTunnel: SSHTunnel = {
      enabled: true,
      ssh_host: source.ssh_host,
    };

    if (source.ssh_port !== undefined) {
      sshTunnel.ssh_port = source.ssh_port;
    }
    if (source.ssh_user) {
      sshTunnel.ssh_user = source.ssh_user;
    }

    dataSource.ssh_tunnel = sshTunnel;
  }

  // Add tools for this source
  return { ...dataSource, tools: getToolsForSource(source.id, config) };
}

/**
 * GET /api/sources
 * List all data sources
 */
export function listSources(config: Config, res: Response): void {
  try {
    res.json(Array.from(config.sources.values(), (source) => transformSourceConfig(source.config, config)));
  } catch (error) {
    console.error("Error listing sources:", error);
    const errorResponse: ErrorResponse = {
      error: error instanceof Error ? error.message : "Internal server error",
    };
    res.status(500).json(errorResponse);
  }
}

/**
 * GET /api/sources/:sourceId
 * Get a specific data source by ID
 */
export function getSource(config: Config, sourceId: string, res: Response): void {
  try {
    const sourceConfig = config.sources.get(sourceId)?.config;
    if (!sourceConfig) {
      const errorResponse: ErrorResponse = {
        error: "Source not found",
        source_id: sourceId,
      };
      res.status(404).json(errorResponse);
      return;
    }

    // Transform and return
    const dataSource = transformSourceConfig(sourceConfig, config);
    res.json(dataSource);
  } catch (error) {
    console.error(`Error getting source ${sourceId}:`, error);
    const errorResponse: ErrorResponse = {
      error: error instanceof Error ? error.message : "Internal server error",
    };
    res.status(500).json(errorResponse);
  }
}
