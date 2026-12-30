import { parsePort } from "./port.js";
import { expandHomeDir } from "../utils/home-dir.js";
import { MAX_KEEPALIVE_SECONDS, validKeepalive } from "../utils/ssh-keepalive.js";
import { parseHostKeyFingerprints } from "../utils/ssh-host-key.js";

const REMOVED = [
  { flag: "readonly", env: "READONLY", toml: "readonly = true", anchor: "read-only-mode" },
  { flag: "max-rows", env: "MAX_ROWS", toml: "max_rows = 1000", anchor: "row-limiting" },
] as const;

// Ignoring an old READONLY setting could start a writable server.
function failRemovedSetting(label: string, setting: (typeof REMOVED)[number]): never {
  console.error(`
ERROR: ${label} is no longer supported.
Use dbhub.toml with [[tools]] configuration instead:

  [[sources]]
  id = "default"
  dsn = "..."

  [[tools]]
  name = "execute_sql"
  source = "default"
  ${setting.toml}

See https://dbhub.ai/docs/tools/execute-sql#${setting.anchor} for details.
`);
  process.exit(1);
}

// Check both the inherited environment and any file subsequently loaded.
export function rejectRemovedEnvVars(): void {
  for (const setting of REMOVED) {
    if (process.env[setting.env] !== undefined) failRemovedSetting(`${setting.env} environment variable`, setting);
  }
}

function transport(value: string, label: string): "stdio" | "http" {
  const type = value.trim().toLowerCase();
  if (type === "http" || type === "stdio") return type;
  // TRANSPORT may belong to another program. An explicit flag must be valid.
  if (label === "TRANSPORT") return "stdio";
  console.error(`ERROR: Invalid --transport value "${value}". Use "stdio" or "http".`);
  process.exit(1);
}

function oracleThick(value: string, label: string): boolean {
  switch (value.trim().toLowerCase()) {
    case "true":
    case "1":
      return true;
    case "false":
    case "0":
      return false;
    default:
      throw new Error(`Invalid value for ${label}: "${value}". Use true or false.`);
  }
}

function keepalive(max = Number.MAX_SAFE_INTEGER) {
  return (value: string, label: string): number => {
    const parsed = Number(value);
    if (!value.trim() || !validKeepalive(parsed, max)) {
      throw new Error(`Invalid value for ${label.replace(/^--/, "")}. Expected an integer between 0 and ${max}.`);
    }
    return parsed;
  };
}

const text = (value: string) => value;
const commaList = (value: string) => value.split(",").map(item => item.trim()).filter(Boolean);

interface Option {
  env?: string;
  /** Require a nonblank CLI argument and show this example on failure. */
  requiredValue?: string;
  /** A bare flag is valid but an explicit empty assignment is an error. */
  booleanFlag?: boolean;
  /** Preserve whitespace in credentials. An empty pin must reach its validator. */
  envValue?: "trim" | "allow-empty";
  default?: unknown;
  parse(value: string, label: string): unknown;
}

// Keys are the flags as spelled on the command line. Only read an option
// when it applies (e.g. HTTP bind settings are irrelevant on stdio).
const OPTIONS = {
  demo: { parse: (value: string) => value === "true", default: false },
  config: { requiredValue: "./dbhub.toml", parse: expandHomeDir },
  dsn: { env: "DSN", parse: text },
  id: { env: "ID", parse: text },
  transport: { env: "TRANSPORT", parse: transport, default: "stdio" },
  port: { env: "PORT", parse: (value, label) => parsePort(value, label, 0), default: 8080 },
  host: {
    env: "DBHUB_HOST", envValue: "trim", requiredValue: "127.0.0.1",
    parse: text, default: "0.0.0.0",
  },
  "allowed-hosts": {
    env: "DBHUB_ALLOWED_HOSTS", envValue: "trim", requiredValue: "db.internal,app.example.com",
    parse: commaList, default: [],
  },
  "auth-token": {
    env: "DBHUB_AUTH_TOKEN", envValue: "trim", requiredValue: "secret1,secret2",
    parse: commaList, default: [],
  },
  "oracle-thick": {
    env: "DBHUB_ORACLE_THICK", envValue: "trim", booleanFlag: true, parse: oracleThick, default: false,
  },

  "ssh-host": { env: "SSH_HOST", parse: text },
  "ssh-port": { env: "SSH_PORT", parse: parsePort },
  "ssh-user": { env: "SSH_USER", parse: text },
  "ssh-password": { env: "SSH_PASSWORD", parse: text },
  "ssh-key": { env: "SSH_KEY", parse: expandHomeDir },
  "ssh-passphrase": { env: "SSH_PASSPHRASE", parse: text },
  "ssh-agent": { requiredValue: "~/.ssh/agent.sock", parse: expandHomeDir },
  "ssh-proxy-jump": { env: "SSH_PROXY_JUMP", parse: text },
  "ssh-keepalive-interval": { env: "SSH_KEEPALIVE_INTERVAL", parse: keepalive(MAX_KEEPALIVE_SECONDS) },
  "ssh-keepalive-count-max": { env: "SSH_KEEPALIVE_COUNT_MAX", parse: keepalive() },
  "ssh-host-key-fingerprint": {
    env: "SSH_HOST_KEY_FINGERPRINT", envValue: "allow-empty", requiredValue: "SHA256:...",
    parse: (value: string) => parseHostKeyFingerprints(value)?.join(","),
  },
} as const satisfies Record<string, Option>;

type Flag = keyof typeof OPTIONS;
type Value<K extends Flag> = ReturnType<(typeof OPTIONS)[K]["parse"]> |
  ((typeof OPTIONS)[K] extends { default: unknown } ? never : undefined);

interface Argument {
  value: string;
  missing: boolean;
  emptyAssignment: boolean;
}

/** Parse argv once. Read environment values lazily so .env can supply them. */
export class CliOptions {
  private readonly flags = new Map<string, Argument>();

  constructor(argv: readonly string[] = process.argv.slice(2)) {
    for (let i = 0; i < argv.length; i++) {
      const token = argv[i];
      if (!token.startsWith("--")) continue;
      const equals = token.indexOf("=");
      const name = token.slice(2, equals < 0 ? undefined : equals);
      const removed = REMOVED.find(setting => setting.flag === name);
      if (removed) failRemovedSetting(`--${name} flag`, removed);

      const inline = equals < 0 ? undefined : token.slice(equals + 1);
      const next = argv[i + 1];
      const value = inline || (next !== undefined && !next.startsWith("--") ? argv[++i] : undefined);
      // The last value wins, but a duplicate cannot hide a missing argument.
      const prior = this.flags.get(name);
      this.flags.set(name, {
        value: value ?? "true",
        missing: !!prior?.missing || inline === "" || !value,
        emptyAssignment: !!prior?.emptyAssignment || inline === "",
      });
    }
  }

  has(name: Flag): boolean {
    return !!this.flags.get(name)?.value;
  }

  get<K extends Flag>(name: K): Value<K> {
    return this.resolve(name).value;
  }

  resolve<K extends Flag>(name: K): { value: Value<K>; source: string };
  resolve(name: Flag) {
    const spec: Option = OPTIONS[name];
    const arg = this.flags.get(name);
    // An empty positional (e.g. --port "") falls through to the environment
    // unless this flag explicitly checks missing or empty values.
    if (arg && (arg.value || spec.requiredValue || spec.booleanFlag)) {
      if (spec.requiredValue && (arg.missing || !arg.value.trim())) {
        console.error(`ERROR: --${name} requires a value (e.g., --${name}=${spec.requiredValue}).`);
        process.exit(1);
      }
      const raw = spec.booleanFlag && arg.emptyAssignment ? "" : arg.value;
      const value = spec.requiredValue ? raw.trim() : raw;
      return { value: spec.parse(value, `--${name}`), source: "command line argument" };
    }

    if (spec.env) {
      const raw = process.env[spec.env];
      const value = spec.envValue === "trim" ? raw?.trim() : raw;
      if (value !== undefined && (value || spec.envValue === "allow-empty")) {
        return { value: spec.parse(value, spec.env), source: "environment variable" };
      }
    }
    return { value: spec.default, source: "default" };
  }
}
