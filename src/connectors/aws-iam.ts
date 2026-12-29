import type { Source } from "../config/live.js";
import type { SourceConfig } from "../types/config.js";
import { generateRdsAuthToken } from "../utils/aws-rds-signer.js";
import { iamSslMode, readSslMode } from "../utils/dsn-ssl.js";
import { SafeURL, bracketIPv6, decodePart } from "../utils/safe-url.js";
import { getDefaultPortForType, supportsAwsIam } from "./databases.js";
import type { ConnectorConfig } from "./interface.js";

/** Check settings both at TOML load time and for directly supplied sources. */
export function resolveAwsIam(source: SourceConfig, prefix: string) {
  const { type, aws_iam_auth, aws_region, aws_profile } = source;
  if (aws_iam_auth !== undefined && typeof aws_iam_auth !== "boolean") {
    throw new Error(`${prefix} has invalid aws_iam_auth. Must be a boolean (true or false).`);
  }
  for (const field of ["aws_region", "aws_profile"] as const) {
    const value = source[field];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) {
      throw new Error(`${prefix} has invalid ${field}. Must be a non-empty string.`);
    }
  }
  if (!aws_iam_auth) {
    if (aws_profile) throw new Error(`${prefix} aws_profile requires aws_iam_auth = true.`);
    return;
  }
  if (!supportsAwsIam(type)) {
    throw new Error(`${prefix} has aws_iam_auth enabled, but this is only supported for postgres, mysql, and mariadb sources.`);
  }
  if (!aws_region) throw new Error(`${prefix} has aws_iam_auth enabled but aws_region is not specified.`);
  return { type, region: aws_region, profile: aws_profile };
}

export type ConnectionAuth = { dsn: string } & Pick<ConnectorConfig, "password" | "iamToken">;

/** Sign the database endpoint before SSH rewrites it. Keep generated tokens out of the DSN. */
export async function connectionAuth(source: Source, dsn: string): Promise<ConnectionAuth> {
  const { config } = source;
  const iam = resolveAwsIam(config, `Source '${config.id}'`);
  if (!iam) return { dsn };

  const url = new SafeURL(dsn);
  const { type, region, profile } = iam;
  const { hostname } = url;
  const username = config.user || url.username;
  const port = url.port ? parseInt(url.port, 10) : getDefaultPortForType(type);
  if (!hostname || !username || !port) {
    throw new Error(`Source '${config.id}': unable to resolve host, username, or port for AWS IAM authentication`);
  }

  // Validate all occurrences, then emit a single mode without weakening verification.
  const mode = iamSslMode(readSslMode(dsn, type));
  const query = [`sslmode=${mode}`];
  for (const [key, value] of url.searchParams) {
    if (decodePart(key) !== "sslmode") query.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  const endpoint = `${url.protocol}//${encodeURIComponent(username)}:@${bracketIPv6(hostname)}:${port}${url.pathname || "/"}?${query.join("&")}`;

  // A socket timeout can leave a credential helper running. Share only that
  // pending request, never a completed token or a failure.
  const password = () => {
    source.pendingIamToken ??= generateRdsAuthToken({ hostname, port, username, region, profile })
      .finally(() => { source.pendingIamToken = undefined; });
    return source.pendingIamToken;
  };

  // pg asks for a password per socket. The MySQL drivers use one token per pool.
  return type === "postgres" ? { dsn: endpoint, password } : { dsn: endpoint, iamToken: await password() };
}
