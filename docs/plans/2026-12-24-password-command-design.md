# Dynamic database passwords with `password_command`

**Proposed, 2026-12-24.** Unscheduled. This adds one optional TOML field
to PostgreSQL sources. Existing configurations keep their current behavior.

## Goal

Let an operator retrieve a rotating password or short-lived login token
when PostgreSQL needs it, without editing TOML or restarting DBHub. The
source owns the database login and connection pool. [Per-principal tool
access](2026-12-22-per-principal-tool-access-design.md) controls who may use the
source through DBHub. Either feature can ship independently.

## Configuration

Install a helper on the DBHub host and configure it to authenticate
noninteractively as the DBHub operating system account. For example,
[1Password CLI](https://developer.1password.com/docs/cli/reference/commands/read/)
can retrieve a fixed user's password.

```toml
[[sources]]
id = "production"
type = "postgres"
host = "db.example.com"
port = 5432
database = "app"
user = "report_reader"
sslmode = "verify-full"
password_command = ["op", "read", "op://production/database/password"]
```

For a PostgreSQL source configured for Cloud SQL IAM login, replace the
last line with a token generator, as in [pgconsole's example](https://github.com/pgplex/pgconsole/blob/89053580544d8300abeb22f9091614762a1e402c/pgconsole.example.toml#L159-L163).

```toml
password_command = ["gcloud", "sql", "generate-login-token", "--application-default-credential"]
```

The [TOML loader](../../src/config/toml-loader.ts) validates the command
without running it. Require individual PostgreSQL connection fields and
an explicit username. Accept an array of strings containing the executable
and optional literal arguments. Reject the following at load time.

- Other connectors, a `dsn`, a `password` field (even empty) or
  `aws_iam_auth = true` alongside the command.
- A shell string, an empty array, a blank executable, non-string arguments
  or NUL bytes.
- `${ENV_VAR}` substitutions in the command array. Check before general
  interpolation. Put secret references in arguments to keep credentials
  out of the process list.

## Connection lifecycle

Reuse the existing [PostgreSQL password callback](../../src/connectors/interface.ts)
and [pool configuration](../../src/connectors/postgres/index.ts). The
[driver](https://node-postgres.com/features/connecting) can request a
password asynchronously during login.

```ts
type PasswordProvider = () => Promise<string>
```

1. In the [connector manager](../../src/connectors/manager.ts), select the
   callback for the configured source. The existing AWS IAM signer and the
   command helper can each supply this function. Leave static passwords,
   passwordless authentication and AWS refresh behavior unchanged.
2. Run the helper when a new physical connection requests a password.
   Eager sources can do this at startup. Lazy sources wait for first use.
   Validation, tool discovery and metadata requests never launch a helper.
3. Share one pending invocation among concurrent logins for the same source
   configuration, as DBHub does for AWS IAM. Clear the pending promise in
   `finally` on success or failure. Never share results across sources or
   carry them into a replacement configuration.
4. A later login requests a fresh password. Reusing an authenticated
   connection runs no command. Rotation does not end existing sessions.
   A failed lookup fails that login without falling back to another
   credential or replaying SQL. The next login can try again.

On removal, replacement or shutdown, stop pending helpers and ignore late
results. Follow the [watcher's existing rollback behavior](../../src/utils/config-watcher.ts)
for a failed eager replacement. Report which source configuration is active.
A lazy source reports failure on first connection. Unchanged sources retain
their pools.

## Execution and trust

**Anyone who can edit the command can run code as DBHub.** Protect the
explicitly selected TOML file, its directory, executable and search path,
including during hot reload. Prefer absolute executable paths on shared
hosts. Callers and tool arguments cannot select or modify the command.

Adapt [pgconsole's process safeguards](https://github.com/pgplex/pgconsole/blob/89053580544d8300abeb22f9091614762a1e402c/server/lib/password-command.ts).

- Spawn directly with no shell. Close stdin, capture stdout and discard
  stderr. Pass a documented allowlist of environment variables for executable
  lookup, home/config paths and supported authentication methods. Exclude
  unrelated DBHub credentials. A restricted environment is no sandbox.
- Limit execution to 10 seconds and stdout to 64 KiB. Stop the process tree
  on timeout, excessive output, cancellation or shutdown. Fail clearly on
  platforms where safe process cleanup is unavailable, including Windows
  until a suitable implementation exists.
- Require successful exit and closed stdout. Decode UTF-8 strictly. Strip
  one optional trailing LF or CRLF and preserve spaces. Reject empty output,
  embedded line breaks and NULs. Treat the result as an opaque password.
- Report only the source ID and a sanitized reason. Keep raw spawn errors,
  arguments, environment, output and resolved credentials out of logs,
  traces, Workbench, MCP responses and DSNs. Refuse execution when
  child-process debug logging would expose arguments or environment.

## Verification

- Parse both examples. Test invalid commands and conflicting fields.
  Confirm that validation, discovery and unused lazy sources spawn nothing.
- Use a fake helper to check literal arguments, the environment allowlist,
  UTF-8, whitespace, output limits, missing executables, nonzero exits,
  timeouts, process cleanup and redaction across diagnostic surfaces.
- Count invocations. Concurrent logins on one source share a pending call.
  Independent sources do not. After either success or failure, a later
  login runs the helper again.
- With PostgreSQL, reuse a pooled session, rotate the password and force a
  second connection. Verify fresh authentication, recovery from login
  failure, no SQL retry and cleanup during reload or shutdown.
- Check static passwords, passwordless connections, SSH tunnels and existing
  AWS IAM paths, including MySQL and MariaDB pool rotation.

## Deferred

DBHub already reuses PostgreSQL sessions. Add password caching only if
measured helper invocation costs justify it. Other connectors need their
own login or pool refresh strategy. Revisit a broader provider interface
only when a real integration requires dynamic usernames, expiration or
lease renewal. Native Vault integration and a public provider API are
outside this release.
