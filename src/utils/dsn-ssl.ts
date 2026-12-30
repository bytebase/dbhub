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
export function readSslMode(source: string | ReadonlyMap<string, string[]>, type: SqlConnectorType): SslMode | undefined {
  const values = typeof source === "string" ? decodedQuery(source).getAll("sslmode") : source.get("sslmode") ?? [];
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

/** IAM requires encryption even when the DSN omits or disables TLS. */
export function iamSslMode(mode: SslMode | undefined): SslMode {
  return !mode || mode === "disable" ? "require" : mode;
}

// mysql2 opts in to hostname verification. Node TLS (pg and MariaDB) opts out.
// Drivers mutate the options, so each connection config needs its own object.
export function tlsOptions(type: "postgres" | "mysql" | "mariadb", mode: SslMode | undefined) {
  if (!mode || mode === "disable") return;
  if (type === "mysql" && mode === "verify-full") return { rejectUnauthorized: true, verifyIdentity: true };
  if (type !== "mysql" && mode === "verify-ca") return { rejectUnauthorized: true, checkServerIdentity: () => undefined };
  return { rejectUnauthorized: mode !== "require" };
}

export const SSL_FILES = ["sslrootcert", "sslcert", "sslkey"] as const;
export type PemPaths = Partial<Record<(typeof SSL_FILES)[number], string>>;

/** Both TOML and direct PostgreSQL DSNs must reject certificates that TLS would ignore. */
export function postgresCertificateError(mode: SslMode | undefined, { sslrootcert, sslcert, sslkey }: PemPaths) {
  if (sslrootcert !== undefined && mode !== "verify-ca" && mode !== "verify-full") {
    return `sslrootcert requires sslmode 'verify-ca' or 'verify-full' (got '${mode ?? "not set"}')`;
  }
  if ((sslcert === undefined) !== (sslkey === undefined)) {
    const missing = sslcert === undefined ? "sslkey without sslcert" : "sslcert without sslkey";
    return `${missing}. sslcert and sslkey must be set together for client certificate authentication`;
  }
  if (sslcert !== undefined && !CLIENT_CERT_SSL_MODES.includes(mode ?? "")) {
    return `sslcert/sslkey require sslmode to be one of ${CLIENT_CERT_SSL_MODES.join(", ")} (got '${mode ?? "not set"}')`;
  }
}
