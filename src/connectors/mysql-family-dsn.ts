import { assertDSNScheme, obfuscateDSNPassword } from "../utils/dsn-obfuscate.js";
import { readSslMode } from "../utils/dsn-ssl.js";
import { SafeURL } from "../utils/safe-url.js";
import { DATABASES } from "./databases.js";
import type { ConnectorConfig } from "./interface.js";

class MissingDatabaseError extends Error {
  name = "MissingDatabaseError";
}

export function parseMySQLFamilyDsn(dsn: string, type: "mysql" | "mariadb", config?: ConnectorConfig) {
  assertDSNScheme(dsn, type);
  const { name, port } = DATABASES[type];
  try {
    const url = new SafeURL(dsn);
    const database = url.database;
    // USE cannot reliably switch databases across pooled connections.
    if (!database) {
      throw new MissingDatabaseError(
        `${name} DSN must name a database.\n` +
        `Provided: ${obfuscateDSNPassword(dsn)}\n` +
        "Add the database to the DSN, e.g. ...:3306/mydb\n" +
        "To work with several databases, define one [[sources]] entry per database in a TOML config file: https://dbhub.ai/docs/config/toml"
      );
    }

    const options = {
      host: url.hostname,
      port: url.port ? parseInt(url.port) : port,
      database,
      user: url.username,
      password: url.password,
      multipleStatements: true,
      ...(config?.connectionTimeoutSeconds !== undefined && { connectTimeout: config.connectionTimeoutSeconds * 1000 }),
      ...(config?.timezone !== undefined && { timezone: config.timezone }),
    };

    // AWS RDS IAM requires TLS. Keep any stronger verification the caller requested.
    const iam = url.password.includes("X-Amz-Credential");
    let sslmode = readSslMode(dsn, type);
    if (iam && (!sslmode || sslmode === "disable")) sslmode = "require";
    return { options, sslmode, iam };
  } catch (error) {
    if (error instanceof MissingDatabaseError) throw error;
    throw new Error(`Failed to parse ${name} DSN: ${error instanceof Error ? error.message : String(error)}`);
  }
}
