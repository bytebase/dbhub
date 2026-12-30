import type { ConnectionParams } from "../../types/config.js";
import { expandHomeDir } from "../../utils/home-dir.js";

export const ORACLE_WALLET_FIELDS = ["wallet_location", "wallet_password", "ssl_server_cert_dn"] as const;
type Wallet = Pick<ConnectionParams, (typeof ORACLE_WALLET_FIELDS)[number]>;

/** Resolve TOML and DSN values together before checking dependencies between them. */
export function resolveOracleWallet(
  fields: Pick<ConnectionParams, keyof Wallet | "sslmode">,
  query?: Map<string, string[]>,
  prefix = "Oracle DSN",
) {
  const wallet: Wallet = {};
  const useTls = fields.sslmode === "require" || fields.sslmode === "verify-full";
  for (const key of ORACLE_WALLET_FIELDS) {
    const values = query?.get(key);
    if (values && values.length > 1) throw new Error(`${prefix} has ${key} more than once in the DSN.`);
    const param = values?.[0];
    const value = fields[key] ?? param;
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`${prefix} has invalid ${key}. Must be a non-empty string.`);
    }
    const normalize = (input: string) => key === "wallet_location" ? expandHomeDir(input) : input;
    wallet[key] = normalize(value);
    if (param !== undefined && wallet[key] !== normalize(param)) {
      // Never include the wallet password in a conflict message.
      throw new Error(`${prefix} has conflicting ${key}. Set it in only one place, or make the two values match.`);
    }
    if (!useTls) {
      throw new Error(
        `${prefix} has ${key} but sslmode is '${fields.sslmode ?? "not set"}'. ` +
        "Oracle wallet options require sslmode 'require' or 'verify-full'."
      );
    }
  }
  if (wallet.wallet_password && !wallet.wallet_location) {
    throw new Error(`${prefix} has wallet_password but no wallet_location.`);
  }
  return { wallet, useTls };
}
