import type { ConnectorType } from "../connectors/databases.js";
import { decodePart } from "./safe-url.js";

export const MASK = "********";

export function maskPassword(raw: string): string {
  return MASK.slice(0, decodePart(raw).length);
}

const SECRET = /password|passwd|pwd|token|secret|signature|credential|(?:api|access|private)[_-]?key|authorization|^(?:auth|key)$|sig$/i;

/** Takes the raw query including its leading ?. Preserve keys, flags and repeated options. */
export function redactQuery(query: string, type?: ConnectorType): string {
  if (!query) return "";
  const pairs = query.slice(1).split("&").map((pair) => {
    const eq = pair.indexOf("=");
    if (eq < 0) return pair;
    const key = decodePart(pair.slice(0, eq));
    const prefix = pair.slice(0, eq + 1);
    const value = pair.slice(eq + 1);
    // DuckDB extensions can carry signed URLs and extension-specific credentials.
    if (SECRET.test(key) || (type === "duckdb" && /key|auth/i.test(key))) {
      return prefix + (type === "duckdb" ? MASK : maskPassword(value));
    }
    if (type === "mongodb" && key.toLowerCase() === "authmechanismproperties") {
      const decoded = decodePart(value);
      const masked = decoded.replace(/(AWS_SESSION_TOKEN:)[^,]*/gi, "$1" + MASK);
      if (masked !== decoded) return prefix + masked;
    }
    return pair;
  });
  return "?" + pairs.join("&");
}
