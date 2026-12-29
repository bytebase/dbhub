import { readFile } from "node:fs/promises";
import pg from "pg";
import { type PemPaths, type SslMode, postgresCertificateError, tlsOptions } from "../../utils/dsn-ssl.js";
import { expandHomeDir } from "../../utils/home-dir.js";

export class FailedToReadCertificate extends Error {
  name = "FailedToReadCertificate";
}

async function readPem(path: string, label: string): Promise<string> {
  const file = expandHomeDir(path);
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    throw new FailedToReadCertificate(
      `Failed to read SSL ${label} at '${file}': ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

// Read the whole set before publishing any changes to the pool's TLS options.
async function loadPems({ sslrootcert, sslcert, sslkey }: PemPaths) {
  const pems: { ca?: string; cert?: string; key?: string } = {};
  if (sslrootcert) pems.ca = await readPem(sslrootcert, "root certificate");
  if (sslcert && sslkey) {
    pems.key = await readPem(sslkey, "client key");
    if (pems.key.includes("ENCRYPTED PRIVATE KEY") || pems.key.includes("Proc-Type: 4,ENCRYPTED")) {
      throw new FailedToReadCertificate(
        `SSL client key at '${sslkey}' is encrypted; encrypted private keys are not supported. ` +
        "Decrypt it first, e.g. 'openssl pkey -in client.key -out client-plain.key'"
      );
    }
    pems.cert = await readPem(sslcert, "client certificate");
  }
  return pems;
}

// pg-pool calls connect(callback) once per physical connection. Reload here
// so rotated files take effect without restarting or closing existing sockets.
function rotatingPemClient(paths: PemPaths): typeof pg.Client {
  return class extends pg.Client {
    connect(): Promise<void>;
    connect(callback: (err: Error) => void): void;
    connect(callback?: (err: Error) => void): Promise<void> | void {
      const ready = loadPems(paths).then(pems => {
        // A pool timeout can destroy the socket while the files are being read.
        if (this.connection.stream.destroyed) throw new Error("Connection terminated before TLS setup");
        Object.assign(this.ssl as unknown as object, pems);
      });
      if (!callback) return ready.then(() => super.connect());
      void ready.then(() => super.connect(callback)).catch(callback);
    }
  };
}

export async function configurePostgresTls(pool: pg.PoolConfig, mode: SslMode | undefined, params: Map<string, string>) {
  const paths = {
    sslrootcert: params.get("sslrootcert"),
    sslcert: params.get("sslcert"),
    sslkey: params.get("sslkey"),
  };
  const error = postgresCertificateError(mode, paths);
  if (error) throw new FailedToReadCertificate(error);

  // Only explicit disable overrides the driver's PGSSLMODE default.
  const ssl = tlsOptions("postgres", mode);
  if (mode === "disable") pool.ssl = false;
  if (!ssl) return;
  pool.ssl = ssl;
  if (paths.sslrootcert || paths.sslcert) {
    Object.assign(ssl, await loadPems(paths));
    pool.Client = rotatingPemClient(paths) as unknown as pg.PoolConfig["Client"];
  }
}
