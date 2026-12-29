import { DATABASES, type ConnectorType, type SqlConnectorType } from "../connectors/databases.js";
import { decodedQuery } from "./safe-url.js";

export const SSL_MODES = ["disable", "require", "verify-ca", "verify-full"] as const;
export const CLIENT_CERT_SSL_MODES: readonly string[] = SSL_MODES.filter(mode => mode !== "disable");
export type SslMode = (typeof SSL_MODES)[number];

export function supportedSslModes(type: ConnectorType | undefined): readonly string[] {
  if (type === "postgres" || type === "mysql" || type === "mariadb") return SSL_MODES;
  if (type === "sqlserver" || type === "oracle" || type === "clickhouse") return ["disable", "require", "verify-full"];
  return ["disable", "require"];
}

/** Validate every occurrence, even a bare or empty sslmode. The last valid mode wins except on SQL Server. */
export function readSslMode(dsn: string, type: SqlConnectorType): SslMode | undefined {
  const values = decodedQuery(dsn).getAll("sslmode");
  const modes = supportedSslModes(type);
  const invalid = values.find(value => !modes.includes(value));
  if (type === "sqlserver" && (values.length > 1 || invalid !== undefined)) {
    throw new Error(`Invalid sslmode. Specify exactly one value: ${modes.join(", ")}`);
  }
  if (invalid !== undefined) {
    if (type === "clickhouse" || type === "oracle") {
      throw new Error(`Unsupported sslmode '${invalid}' for ${DATABASES[type].name}. Supported: ${modes.join(", ")}`);
    }
    throw new Error(`Unsupported sslmode '${invalid}'. Valid values: ${modes.join(", ")}`);
  }
  return values.at(-1) as SslMode | undefined;
}
