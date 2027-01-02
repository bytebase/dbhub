import type { SourceConfig } from "../../types/config.js";

/** MySQL options that may be a TOML field or a DSN option. */
export const MYSQL_FIELDS = ["allowPublicKeyRetrieval"] as const;

/** The driver's code for a login it stopped to avoid fetching the server's key. */
export const PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED = "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED";

/**
 * Resolve the TOML field and the DSN option, at load time and at connect.
 *
 * `allowPublicKeyRetrieval` is off unless it is set to `true`. Without TLS,
 * `caching_sha2_password` and `sha256_password` encrypt the password with the
 * server's RSA key, which the client has to ask the server for. Nothing
 * vouches for that key, so whoever sits on the network path can answer with
 * their own and read the password. mysql2 (3.26.0 and later) refuses to ask
 * unless told to.
 */
export function mysqlOptions(
  query?: ReadonlyMap<string, string[]>,
  fields: Pick<SourceConfig, (typeof MYSQL_FIELDS)[number]> = {},
): { allowPublicKeyRetrieval: boolean } {
  const field = fields.allowPublicKeyRetrieval;
  if (field !== undefined && typeof field !== "boolean") {
    throw new Error("Invalid allowPublicKeyRetrieval. Must be a boolean (true or false).");
  }
  const values = query?.get("allowPublicKeyRetrieval") ?? [];
  // It turns a protection off: take no guess at a repeated or misspelled value.
  if (values.length > 1) throw new Error("Specify allowPublicKeyRetrieval only once.");
  const [value] = values;
  if (value !== undefined && value !== "true" && value !== "false") {
    throw new Error("Invalid allowPublicKeyRetrieval. Valid values: true, false");
  }
  return { allowPublicKeyRetrieval: field ?? value === "true" };
}

/** Whether `error` is the login mysql2 stopped to avoid fetching the server's key. */
export function isPublicKeyRefusal(error: unknown): error is Error {
  return error instanceof Error && (error as { code?: unknown }).code === PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED;
}

/**
 * The login error mysql2 raises in place of fetching the key, said in terms
 * of what a source can set. The driver's own text names its options (`ssl`,
 * `serverPublicKey`), which are not DBHub's.
 *
 * Any TLS gets the login through, since the password then travels inside it.
 * Only a verifying mode answers the attacker the refusal is about, one who
 * can pose as the server: `require` accepts any certificate.
 */
export function explainPublicKeyRefusal<T>(error: T): T {
  if (isPublicKeyRefusal(error)) {
    error.message =
      "Checking this password (caching_sha2_password or sha256_password) needs the server's RSA public key, " +
      "and DBHub does not fetch it over a connection without TLS, where anyone on the network path could substitute their own key and read the password. " +
      "Use TLS on this source: sslmode=verify-full (or verify-ca) also checks who the server is, and sslmode=require encrypts without checking it. " +
      "If the server has no TLS and you trust the network, set allowPublicKeyRetrieval=true instead.";
  }
  return error;
}
