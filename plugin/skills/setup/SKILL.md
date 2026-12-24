---
name: setup
description: Connect DBHub to a database or fix a failing connection; also covers changing the DSN, write access, or multiple databases.
---

# DBHub Setup

This plugin runs DBHub read-only and caps results at 1000 rows. Where the database connection string (DSN) lives depends on the host you are running in:

- **Claude Code:** entered in the plugin's configuration dialog and stored in Claude Code's secure storage.
- **Codex:** read from the `DBHUB_DSN` environment variable of the environment Codex is started in.

## Connecting or changing the database

1. **Help the user build their DSN** using the [connection strings for each supported database](https://dbhub.ai/docs/supported-databases#example-connection-strings). For example, `postgres://user:password@localhost:5432/dbname` connects to PostgreSQL. Use an absolute path for a local database file because the plugin resolves relative paths from its config directory.

   Recommend a least-privilege, read-only database account. URL-encode special characters in the password. Check [driver options](https://dbhub.ai/docs/config/command-line#param-dsn) for TLS, named instances, and authentication.

2. **Have the user set it themselves** — they should not paste the password into the chat:
   - **Claude Code:** run `/plugin`, open **dbhub** → configuration, and set the connection string there.
   - **Codex:** add `export DBHUB_DSN='<dsn>'` to their shell profile (e.g. `~/.zshrc`), then start Codex from a new shell so it inherits the variable.

3. **Reconnect:**
   - **Claude Code:** run `/mcp` and reconnect the `dbhub` server (or restart Claude Code).
   - **Codex:** restart Codex, then check the `dbhub` server with `/mcp`.

## Troubleshooting a failing connection

- The server exiting at startup with `references unset environment variable(s): DBHUB_DSN` means the DSN never reached it. In Codex, `DBHUB_DSN` is not set in the environment Codex was started from (a desktop app may not inherit your shell profile — if so, register DBHub directly as described in the last section).
- Test the DSN outside the plugin (redact the password in anything shown in chat):
  ```bash
  echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"setup-check","version":"0"}}}' | DBHUB_DSN='<dsn>' npx -y @bytebase/dbhub@latest --transport stdio --config <plugin-root>/dbhub.toml
  ```
  A JSON `initialize` response means the config parsed and the server started; a connection error points at host/port/credentials/SSL.
- Common causes: database unreachable from this machine (host/port, VPN, firewall), wrong `sslmode`, un-encoded special characters in the password, a SQLite path that isn't absolute.
- If the server dies instantly with `sh: dbhub: command not found`, or npm reports a missing `package.json` under `~/.npm/_npx/`, the npx cache entry is corrupted (concurrent or interrupted npx runs can leave it half-installed). Find and remove the entry for `@bytebase/dbhub` under `~/.npm/_npx/*/`, then reconnect — npx will reinstall it cleanly.
- The first launch downloads the package and can take a minute; if the server times out once, reconnect.
- Requires Node.js >= 22.5.0 (`node --version`).

## When this plugin isn't enough

The plugin covers one database, read-only. For write access, multiple databases, SSH tunnels, or custom tools, register DBHub directly with your own TOML config:

```bash
# Claude Code
claude mcp add dbhub -- npx -y @bytebase/dbhub@latest --transport stdio --config /path/to/dbhub.toml

# Codex
codex mcp add dbhub -- npx -y @bytebase/dbhub@latest --transport stdio --config /path/to/dbhub.toml
```

Offer to write that TOML for the user — format reference: https://dbhub.ai/docs/config/toml. Suggest disabling this plugin afterwards to avoid two overlapping DBHub instances.
