import { toTimeoutMs } from "../utils/timeout.js";
import { assertDSNScheme, obfuscateDSNPassword } from "../utils/dsn-obfuscate.js";
import { iamSslMode, readSslMode, tlsOptions } from "../utils/dsn-ssl.js";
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

    const iam = config?.iamToken !== undefined || url.password.includes("X-Amz-Credential");
    const sslmode = readSslMode(dsn, type);
    const options = {
      host: url.hostname,
      port: url.port ? parseInt(url.port) : port,
      database,
      user: url.username,
      password: config?.iamToken ?? url.password,
      multipleStatements: true,
      ssl: tlsOptions(type, iam ? iamSslMode(sslmode) : sslmode),
      ...(config?.connectionTimeoutSeconds !== undefined && { connectTimeout: toTimeoutMs(config.connectionTimeoutSeconds) }),
      ...(config?.timezone !== undefined && { timezone: config.timezone }),
    };

    return { options, iam };
  } catch (error) {
    if (error instanceof MissingDatabaseError) throw error;
    throw new Error(`Failed to parse ${name} DSN: ${error instanceof Error ? error.message : String(error)}`);
  }
}
