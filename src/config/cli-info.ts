/**
 * `--help` and `--version`: answered before any connector loads or any
 * configuration is read, so they work without a DSN and print nothing else.
 */

const HELP = `Usage: dbhub [options]

DBHub is a Model Context Protocol (MCP) server for your databases.
Without --config or --dsn it reads DSN or DB_* from the environment or a .env file.

Database:
  --dsn <dsn>                       Connection string, e.g. postgres://user:pass@host:5432/db  (env: DSN)
  --config <path>                   TOML file with one or more sources and tools (not with --dsn or --id)
  --id <id>                         Source id appended to the tool names, e.g. execute_sql_<id>  (env: ID)
  --demo                            Use the bundled SQLite employee database

Server:
  --transport <stdio|http>          MCP transport (default: stdio)  (env: TRANSPORT)
  --port <port>                     HTTP port (default: 8080)  (env: PORT)
  --host <host>                     HTTP bind address (default: 0.0.0.0)  (env: DBHUB_HOST)
  --allowed-hosts <h1,h2>           Extra hostnames accepted in Host/Origin; "*" disables the check  (env: DBHUB_ALLOWED_HOSTS)
  --auth-token <t1,t2>              Bearer token(s) required on every HTTP request  (env: DBHUB_AUTH_TOKEN)

SSH tunnel:
  --ssh-host <host>                 SSH server hostname or alias from ~/.ssh/config  (env: SSH_HOST)
  --ssh-port <port>                 SSH server port (default: 22)  (env: SSH_PORT)
  --ssh-user <user>                 SSH username  (env: SSH_USER)
  --ssh-password <password>         SSH password  (env: SSH_PASSWORD)
  --ssh-key <path>                  Private key file, or a base64-encoded key  (env: SSH_KEY)
  --ssh-passphrase <passphrase>     Passphrase for an encrypted key  (env: SSH_PASSPHRASE)
  --ssh-agent <socket>              SSH agent socket  (env: SSH_AUTH_SOCK)
  --ssh-proxy-jump <[user@]host>    ProxyJump host(s), comma-separated for chains  (env: SSH_PROXY_JUMP)
  --ssh-keepalive-interval <s>      Seconds between keepalive packets (default: 0, off)  (env: SSH_KEEPALIVE_INTERVAL)
  --ssh-keepalive-count-max <n>     Missed keepalives before the tunnel is dead (default: 3)  (env: SSH_KEEPALIVE_COUNT_MAX)

Other:
  -h, --help                        Show this help and exit
  -v, --version                     Show the version and exit

Documentation: https://dbhub.ai/config/command-line
`;

/**
 * What to print for an informational flag, or null when there is none and the
 * server should start. `--help` wins when both are given.
 */
export function cliInfoOutput(args: readonly string[], version: string): string | null {
  if (args.includes("--help") || args.includes("-h")) {
    return HELP;
  }
  if (args.includes("--version") || args.includes("-v")) {
    return `${version}\n`;
  }
  return null;
}
