# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# DBHub Development Guidelines

DBHub is a zero-dependency, token efficient database MCP server implementing the Model Context Protocol (MCP) server interface. This lightweight server bridges MCP-compatible clients (Claude Desktop, Claude Code, Cursor) with various database systems.

## Commands

- Build: `pnpm run build` - Compiles TypeScript to JavaScript using tsup
- Start: `pnpm run start` - Runs the compiled server
- Dev: `pnpm run dev` - Runs the backend (tsx, HTTP transport, no compilation) and the workbench frontend together; `pnpm run dev:backend` runs the server alone and accepts flags (`pnpm run dev:backend --config=./dbhub.toml`)
- Typecheck: `pnpm run typecheck` - `tsc --noEmit` over `src/`, tests included (CI runs it; Vitest and tsx do not check types)
- Test: `pnpm test` - Run all tests
- Test Watch: `pnpm test:watch` - Run tests in watch mode
- Integration Tests: `pnpm test:integration` - Run database integration tests (requires Docker)
- Build Smoke Test: `pnpm test:build` - After `pnpm run build`, imports each connector chunk in `dist/` to catch CJS drivers bundled into ESM (`scripts/smoke-test-build.mjs` reads the list from `src/connectors/databases.ts`)
- Claude Code Plugin: `plugin/` packages DBHub as a Claude Code plugin — `.mcp.json` launches `npx @bytebase/dbhub` (pinned to the plugin version) against the bundled read-only `plugin/dbhub.toml` (DSN prompted via `userConfig` in `plugin/.claude-plugin/plugin.json`, passed as `DBHUB_DSN`), plus `/dbhub:setup` and `/dbhub:explore` skills. Validate with `claude plugin validate ./plugin`; test with `claude --plugin-dir ./plugin`.
- Codex Plugin: the same `plugin/` directory also serves Codex — `plugin/.codex-plugin/plugin.json` is the manifest and points at `plugin/mcp.codex.json` (not `.mcp.json`, whose `${CLAUDE_PLUGIN_ROOT}`/`${user_config.*}` placeholders Codex doesn't expand). Codex has no install-time prompt, so the server forwards `DBHUB_DSN` from Codex's environment (`env_vars`) and finds `./dbhub.toml` via `cwd = "."` (resolved against the installed plugin root). Skills are shared, so keep them host-neutral. The Codex marketplace is `.agents/plugins/marketplace.json` (Codex prefers it over `.claude-plugin/marketplace.json`). Test with a throwaway home: `CODEX_HOME=/tmp/codex-home codex plugin marketplace add . && CODEX_HOME=/tmp/codex-home codex plugin add dbhub@dbhub`, then `codex mcp list`.
- Versioning: `package.json` is the single source of truth. `pnpm version <bump>` bumps it and auto-runs `scripts/sync-version.mjs`, which propagates the version into `plugin/.claude-plugin/plugin.json`, `plugin/.codex-plugin/plugin.json`, `plugin/.mcp.json`, `plugin/mcp.codex.json`, and `server.json` (files that can't be stamped at build time — the plugin is read straight from git with no build step, and `server.json`'s own version is what the npm publish workflow (`.github/workflows/npm-publish.yml`) checks against the MCP Registry before republishing — the registry publish runs as a post-step of that same workflow, after the npm publish succeeds). `mcpb/manifest.json` needs no sync — `scripts/build-mcpb.mjs` stamps it from `package.json` at build time. `src/__tests__/plugin-consistency.test.ts` fails CI if any of these drift from `package.json`, or if `plugin/dbhub.toml` diverges from `mcpb/dbhub.toml`.
- MCP Bundle: `pnpm run build:mcpb` - Package DBHub as an `.mcpb` bundle for MCPB-compatible clients (Claude Desktop, Claude Code, MCP for Windows; see `mcpb/` and `scripts/build-mcpb.mjs`); `pnpm run test:mcpb` smoke-tests the packed bundle over stdio. Published to GitHub releases by `.github/workflows/mcpb-release.yml`. The bundle is read-only by design (`mcpb/dbhub.toml`), with the DSN supplied via the `DBHUB_DSN` env var declared in `mcpb/manifest.json` (TOML `${ENV_VAR}` interpolation).

## Architecture Overview

The codebase follows a modular architecture centered around the MCP protocol:

```
src/
├── access/              # Per-principal tool access over HTTP
│   └── grants.ts        # Access sections + tool registry → effective grants and token digests
├── config/              # Reading configuration, and the configuration being served
│   ├── cli-options.ts      # CLI flags, environment variables, defaults and parsers
│   ├── env.ts              # Source selection and .env loading
│   ├── toml-loader.ts   # TOML parsing, interpolation and tool validation
│   ├── source-dsn.ts    # Source paths, DSN fields, conflict checks and connection strings
│   ├── source-validation.ts # Per-source and engine-specific option checks
│   ├── access-config.ts # Validation of [[principals]], [[groups]] and [[iam]]
│   ├── prepare.ts       # A file → one complete Config, checked, with nothing connected
│   ├── live.ts          # The one Config being served (sources with their connections, tools)
│   └── reload.ts        # Reload: prepare the file, then publish it
├── connectors/          # Database-specific implementations
│   ├── postgres/        # PostgreSQL connector
│   ├── mysql/           # MySQL connector
│   ├── mariadb/         # MariaDB connector
│   ├── sqlserver/       # SQL Server connector
│   ├── oracle/          # Oracle connector (node-oracledb Thin mode by default, no Instant Client)
│   ├── clickhouse/      # ClickHouse connector (@clickhouse/client over the HTTP interface)
│   ├── duckdb/          # DuckDB connector (embedded @duckdb/node-api; remote targets via DuckDB's ATTACH)
│   ├── mongodb/         # MongoDB connector (mongodb driver; commands instead of SQL, Extended JSON in and out)
│   ├── redis/           # Redis connector (@redis/client; read commands only, key namespaces in place of tables)
│   └── sqlite/          # SQLite connector
├── tools/               # MCP tool handlers
│   ├── execute-sql.ts   # SQL execution handler
│   ├── execute-command.ts # Command handler (takes the place of execute_sql on a MongoDB or Redis source)
│   ├── command-engines.ts # What execute_command does per engine: schema, policy, trace, payload
│   ├── search-objects.ts  # Unified search/list with progressive disclosure
│   ├── explain-sql.ts   # Opt-in EXPLAIN plan tool (never executes the target statement)
│   └── health-check.ts  # Opt-in connection pool + buffer cache metrics tool (Postgres/MySQL/MariaDB/SQL Server/Oracle/ClickHouse/MongoDB)
├── utils/               # Shared utilities
│   ├── dsn-obfuscate.ts # DSN security
│   ├── response-formatter.ts # Output formatting
│   ├── read-only-rules.ts   # What a read-only tool may run, one required entry per engine
│   ├── allowed-keywords.ts  # Read-only SQL classification primitives (apply read-only-rules.ts)
│   ├── result-columns.ts    # Unique column names for result rows (repeats → `_1`, `_2`; connectors fetch rows positionally)
│   ├── sql-access-policy.ts # SQL batch classification and read-only enforcement
│   ├── mongodb-command-policy.ts # MongoDB command → statement class, for the same policy
│   ├── redis-command-policy.ts   # Redis read list → statement class, for the same policy
│   ├── sql-comment.ts       # sqlcommenter tag for statement attribution (build, append, when to withhold)
│   ├── mysql-batch.ts       # MySQL/MariaDB batch boundaries from Omni across SQL modes
│   └── app-identity.ts      # `dbhub/<version>`, the name connections identify as
└── index.ts             # Entry point with transport handling
```

Key architectural patterns:
- **Connector Registry**: Dynamic registration system for database connectors
- **Live configuration**: Everything being served is one `Config` (`src/config/live.ts`), owned by the server’s `ConnectorManager` and read through `manager.config`
  - `sources`: a `Map<id, Source>` in file order (the first is the default); a `Source` is a source's settings plus its connection, tunnel and connect in progress
  - `tools`: the `ToolRegistry`, which also holds the tool definitions built for this configuration
  - `access`: the `AccessState` (`src/access/grants.ts`), present once a configuration has had a principal: which principal may call which `(source id, configured tool name)`, and whose token each SHA-256 digest is. `prepareConfig` builds it against the registry of the same file (`buildAccessState`, which rejects a rule naming a tool its source does not have), so publishing a configuration publishes its grants with its tools. A file with no principal gets `NO_PRINCIPALS` when the live configuration has `access`: authentication, once on, stays on until restart, and that is decided in `prepareConfig`, not by a flag
  - `prepareConfig(file, manager)` (`src/config/prepare.ts`) builds one from a file without connecting to anything, and registers every tool on a throwaway server, so a file that could not be served is rejected before anything changes. Startup and reload both go prepare → publish
  - Unchanged means the same object: preparing against the live configuration reuses the `Source` and tool objects whose settings are equal, and everything after tells changed from unchanged by identity
- **Connector Manager**: Opens and closes the connections of the live sources (`src/connectors/manager.ts`)
  - `start(file)` prepares and publishes the first configuration and connects its sources that are not `lazy`; a failure stops startup
  - `reload(file)` prepares against the live configuration, then publishes it in one synchronous step. Removed and changed sources lose their connections (closed in the background), new ones connect in the background. A source that cannot connect is logged and retried by its next call; there is no rollback
  - Closes and connects of one source id run in order on a per-id promise chain, each waiting at most 30 s for the one before. A queued connect whose source was replaced never starts, and one that finishes on a replaced source closes what it opened
  - Every connection is opened by `connectSource`, whatever asked for it (startup, a reload, a tool call on a source without one, an IAM token refresh), and that is where a failure is logged: one line, `Source 'x' failed to connect: <driver's message>`, the same for every engine. Connectors must not log a failed connect themselves, and nothing passes the error object to `console.error` (Node prints its stack and every driver field; use `errorLine` from `src/utils/error-text.ts`). A tool call answers with a classified error that leaves the driver's text out, so this line is the only record of it. A caller adds one line only for what is its own: `Startup: ... will not start`, `Config reload: 'x' will retry on its next call.`
  - `src/connectors/aws-iam.ts` uses the original RDS endpoint for signing even through SSH. PostgreSQL gets a password callback per physical connection. MySQL and MariaDB get a token per pool through `ConnectorConfig.iamToken`. After 14 minutes the manager opens the replacement pool before retiring the old one. Only pending signing requests are shared within a live source.
  - `connectWithinLimit` in `src/utils/connect-timeout.ts` gives network connectors `connection_timeout` (30 s by default) plus 2 s for the driver to report its own error. SQLite and DuckDB open files without a deadline. The loader rejects values above `MAX_CONNECTION_TIMEOUT_SECONDS` because Node clamps oversized timers to 1 ms. The manager skips an unrepresentable deadline from a direct caller. Oracle and ClickHouse call `config.onInitScriptStart()` after login and setup to clear the timer before running a script. If the timer fires, the manager reports `ETIMEDOUT` (`SOURCE_UNREACHABLE`), closes the connector immediately and closes it again if login later succeeds.
  - A failed startup connect is fully logged by `start()`, so `server.ts` exits without printing it again. Every other startup failure prints `Fatal error: <message>` through `fatalErrorText`, which keeps the stack only for a `TypeError`/`ReferenceError`/`RangeError`
  - `disconnect()` clears the live configuration synchronously and detaches sources through the same path as a reload. A late connection closes itself. Each tool handler checks and connects through the manager it was built for.
  - `getConnector(sourceId?)` returns connector by ID or default (first). Tool handlers do not look sources up by id: they connect the `Source` they are bound to
  - Reload behavior for users: `docs/docs/config/hot-reload.mdx`; design: `docs/plans/2026-12-25-config-reload-design.md`; tests: `src/config/__tests__/reload.test.ts`
- **Transport Abstraction**: Support for both stdio (desktop tools) and HTTP (network clients)
  - HTTP transport endpoint: `/mcp` (aligns with official MCP SDK standard)
  - Implemented in `src/server.ts` using `createMcpHandler` (MCP SDK v2), which serves both protocol eras from one factory: the stateless 2026-07-28 revision natively, and 2025-era clients via the default `legacy: 'stateless'` fallback (fresh server per request, spec-standard SSE-framed responses; GET/DELETE on the legacy path return 405)
  - The auth middleware (`bearerAuth` in `src/utils/auth-token.ts`) calls `resolveCaller` with the live `access` on every request: `open`, `operator`, `principal` or a `401`. It deletes `req.headers.authorization` from every request it lets through, because the SDK copies the request's headers to tool handlers (`ctx.http.req.headers`) whatever `req.auth` says: past the middleware a request carries who it is from and never the credential (`src/utils/__tests__/auth-middleware.test.ts` checks this against the SDK in both eras). For a principal it sets `req.auth = { token: "", clientId: id, scopes: [] }`, which the SDK hands to the server factory as `ctx.authInfo`; `createServer(ctx)` then registers only the tools `isGranted` allows, declares the tools capability (so a principal with no grant lists `[]`, not "method not found") and leaves out the `tools/list` cache hint. A tool a principal lacks is not registered, so the SDK answers a call to it as it answers a made-up name. The same goes for a custom tool with a bound parameter (`needsPrincipal`) and any caller that is no principal. `/mcp` is routed right after the auth middleware, and a middleware after it (`operatorsOnly`) answers `403` to a principal on everything else (the Workbench and `/api/*`). stdio serves every tool but those. Tests: `src/__tests__/http-auth.integration.test.ts` (both eras, and reloads; each reload case starts with `reset()`, so it passes when run alone), `src/access/__tests__/grants.test.ts`
  - stdio uses `serveStdio` from `@modelcontextprotocol/server/stdio` (era pinned per connection)
  - A stdio server lives as long as its connection, so `server.ts` sets a publish hook (`connectorManager.onPublish`) that removes its registered tools and registers the live definitions on every reload. `debouncedNotificationMethods` folds the notices that sends into one `notifications/tools/list_changed`. HTTP builds a server per request and needs no hook. Tests in `src/__tests__/stdio-reload.integration.test.ts`, on the `spawn-stdio-server.ts` harness (both protocol eras)
  - 2026-07-28 clients get cache hints on `tools/list` (`cacheHints` in `ServerOptions`: 5-minute TTL, `private` scope) and send `Mcp-Method`/`Mcp-Name` headers usable for gateway routing/rate-limiting
  - Tests in `src/__tests__/json-rpc-integration.test.ts`
- **Tool Handlers**: Clean separation of MCP protocol concerns
  - Every handler (built-in and custom) runs inside `runToolRequest` (`src/utils/tool-handler-helpers.ts`): it connects lazily, shapes the success/error envelope, classifies connection failures and records the request trace. A handler body returns its data and throws `ToolError(message, code)` for failures it diagnoses itself.
  - A handler is bound to the `Source` and the tool settings object of the configuration it was built for (`ToolBinding`), and reads `readonly`/`max_rows` from that object. `runToolRequest` refuses a call with `CONFIG_CHANGED` when either is no longer the live one, checked before the body runs and again in the step that hands it the connector: a call runs under the tool it was sent to, or not at all.
  - The same check (`assertUnchanged`) refuses a call by a named principal whose grant is not in the live configuration (`isGranted`), with the same `CONFIG_CHANGED` error word for word: a revoked grant reads like a removed tool. Definitions are shared by every request, so a handler learns its caller from the request (`getPrincipalId` in `src/utils/client-identifier.ts` reads `ctx.http.authInfo.clientId`), never from registration. Operator, open and stdio callers have no principal and skip the check.
  - Bound parameters: a custom tool parameter with `from` (`principal.id` or `principal.claims.<name>`; `BoundParameterConfig`) is filled in by DBHub from the calling principal. `ToolRegistry` validates it and rejects unknown fields on every parameter (`form = "principal.id"` would load as caller input), `buildAccessState` checks that each principal granted the tool has the claim with the declared type, and `prepareConfig` rejects such a tool in a file with no principal. The handler leaves it out of the input schema, which is strict for these tools, and reads the value from the live `access` after `connect()` (`resolveBoundParameter`), failing with `PRINCIPAL_REQUIRED` rather than falling back to an argument, a default or NULL. Claim values are never logged: the error's `Parameters:` line shows `"<bound>"`, and the API returns `from` only. Design: `docs/plans/2026-12-28-principal-parameters-design.md`.
  - Query attribution: `runToolRequest` builds the attribution (`toolName`, `sqlComment`) that handlers spread into `ExecuteOptions`; connectors apply it at the driver call — a trailing comment (PostgreSQL, MySQL, MariaDB, SQL Server), the `log_comment` setting (ClickHouse) or the session action (Oracle). Always on, no option. See `docs/docs/config/query-attribution.mdx`. A call by a named principal is attributed to it in three places, all from `runToolRequest`: a `principal` key in the tag (`buildSqlComment`), a `principal` field in the request trace (the Workbench shows the column when any request has one), and one line on stderr when the call ends, `access principal=alice source=production tool=execute_sql outcome=ok duration_ms=42`. `tool` is the configured name, as `[[iam]]` lists it, and `outcome` is `ok` or the error code. The line holds nothing of the request or of an error message, and its values go through `percentEncode` whole (a source ID is free text; the tag's 64-character cut is not applied, since two long IDs can differ only after it and the line outlives the trace). Other callers get none of the three, and neither does a call whose arguments fail the tool's input schema: the SDK answers it before any handler runs. Tests: `src/tools/__tests__/tool-handler-helpers.test.ts`, and end to end in `http-auth.integration.test.ts` and the "statement attribution" block of `json-rpc-integration.test.ts`.
  - Declare each built-in once in `src/tools/builtin-tools.ts`. Its key is the tool kind. Defaults, source compatibility, input schema, description, access and handler all come from this declaration. The Workbench reads `kind` from the API, so include new kinds in `src/api/openapi.yaml` and regenerate the types. Test the prepared MCP and API definitions in `builtin-tools.test.ts`.
  - Multi-database routing is by tool name, not by parameter: one tool instance is registered per source, named `execute_sql_{source_id}` / `search_objects_{source_id}` (single-source configs keep the bare `execute_sql` / `search_objects` names). See `src/tools/index.ts` and `src/api/tools.ts`. `source_id` appears in tool *output* metadata only.
- **Token-Efficient Schema Exploration**: Unified search/list tool with progressive disclosure
  - `search_objects`: Single tool for both pattern-based search and listing all objects
  - Pattern parameter defaults to `%` (match all) - optional for listing use cases
  - Detail levels: `names` (minimal), `summary` (with metadata), `full` (complete structure)
  - Supports: schemas, tables, views, columns, procedures, functions, indexes
  - Catalog reads are batched where a connector has the optional method: `getColumns(schema, relations)` for columns, names or details, and `getIndexNames` for index names (every SQL engine but SQLite). A detailed column search reads the first relation alone, then 10, then groups of 100; a `full` table or view search reads the columns of its page in one call. Maps are keyed by each relation name as requested, a missing key means no visible columns, and a failed batch falls back to `getTableSchema` per relation. MongoDB, Redis and SQLite keep `getTableSchema` only. A batched read is a plain method with its SQL in it that ends in `keyByRequested(rows, names, value, fold?)` (`src/connectors/introspection-utils.ts`), the one place rows are grouped and keyed: the names are a required argument, values keep row order, a name with no rows is left out, and a single name is keyed by the caller's spelling whatever the catalog returned. `createCatalogContractTests` in the integration base checks those rules against the real server for an engine whose test config has `catalog` (ClickHouse calls it itself), and is how engines are kept consistent. Oracle passes its `foldIdentifier` as `fold`. Keep it this plain: no table of queries, runner or registry for catalog reads. Design: `docs/plans/2026-12-31-catalog-reset-design.md`
  - The fallbacks in `src/tools/search-objects.ts` (a view that cannot be listed, a failed batch, a table or schema that cannot be read) are for a read the server refused. An error `connectionFailure` (`src/utils/error-classifier.ts`) recognises, the source unreachable, its tunnel down or a login refused, fails the search instead (`rethrowConnectionFailure`): a pool can have one connection that still answers while every new one is refused, and a search that went on came back successful with the views or the later schemas missing. MongoDB's `Unauthorized` and Atlas's `AtlasError` are the exception, since that is how a database the user may not read is refused; its `AuthenticationFailed`, which only a login gets, fails the search. MySQL's public-key refusal fails the search too (`isPublicKeyRefusal`), though it is left unclassified. An error the classifier does not recognise (the server's `Too many connections`) is still skipped
  - Inspired by Anthropic's MCP code execution patterns for reducing token usage
- **Integration Test Base**: Shared test utilities for consistent connector testing

## Configuration

DBHub supports three configuration methods:

### 1. TOML Configuration File (Multi-Database)
**Recommended for projects requiring multiple database connections**

- Load with `--config=path/to/config.toml` (see `resolveSourceConfigs` in `src/config/env.ts`)
- Configuration structure:
  - `[[sources]]` - Database connection definitions with unique `id` fields
  - `[[tools]]` - Tool configuration (execution settings, custom tools)
  - `[[principals]]`, `[[groups]]`, `[[iam]]` - Optional, HTTP only: named callers with their own bearer tokens, and which tools of a source each may call (`docs/docs/config/access-control.mdx`). Shape and references are validated in `src/config/access-config.ts`; that each granted tool exists on its source in `buildAccessState`. A principal's `token` is checked for unset `${VAR}`s before interpolation, like a source. No message may contain a token, which two rules keep simple. A TOML syntax error is reported by the parser's first line only (what, row, column; `parseToml`), never with its code frame, which quotes lines of the file. An error about the access sections names an entry by its place (`[[iam]] entry 2`) and what is wrong by field and position (`member 2`, `tool 1`), and quotes no value from those sections: `members = ["${OLD_TOKEN}"]` is a reference whose value is a credential, and a token being rotated out is in neither the file nor memory (the live `AccessState` has digests only) while a rejected reload leaves it working, so it cannot be told from a typo. A principal or group ID that contains a principal's or an operator's token is rejected in `buildAccessState`, since IDs are logged on a successful load. The design's examples are `src/__fixtures__/access-examples.ts`, loaded by the loader and grant tests
- Example:
  ```toml
  [[sources]]
  id = "prod_pg"
  dsn = "postgres://user:pass@localhost:5432/production"
  connection_timeout = 60
  query_timeout = 30

  [[sources]]
  id = "staging_mysql"
  type = "mysql"
  host = "localhost"
  database = "staging"
  user = "root"
  password = "secret"

  # Tool configuration (readonly, max_rows are tool-level settings)
  [[tools]]
  name = "execute_sql"
  source = "prod_pg"
  readonly = true
  max_rows = 1000

  [[tools]]
  name = "search_objects"
  source = "prod_pg"
  ```
- Key files:
  - `src/types/config.ts`: TypeScript interfaces for TOML structure
  - `src/config/toml-loader.ts` parses TOML and checks tools. `source-dsn.ts` resolves connection fields and `source-validation.ts` checks source options.
  - `src/config/__tests__/toml-loader.test.ts`: Comprehensive test suite
- Features:
  - Per-source settings: SSH tunnels, timeouts, SSL configuration
  - Per-tool settings: `readonly`, `max_rows` (configured in `[[tools]]` section, not `[[sources]]`)
  - Custom tools: Define reusable, parameterized SQL operations
  - Path expansion for `~/` in file paths
  - Automatic password redaction in logs
  - Hot reload: the file is watched (`src/utils/config-watcher.ts`, which only watches and debounces) and a change is all or nothing; see Live configuration above. `server.ts` starts the watcher only when startup loaded its sources from the file (`configPath` from `resolveSourceConfigs`): `--demo` wins over `--config`, and a demo server must not move to the file's databases
  - First source is the default database
- Usage in MCP tools: each source gets its own tool, suffixed with the normalized source id (e.g. `execute_sql_prod_pg(sql)`, `search_objects_staging_mysql(...)`)
- See `dbhub.toml.example` for complete configuration reference
- Documentation: https://dbhub.ai/docs/config/toml

### 2. Environment Variables (Single Database)
- Copy `.env.example` to `.env` and configure for your database connection
- Two ways to configure:
  - Set `DSN` to a full connection string (recommended)
  - Set individual parameters: `DB_TYPE`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`
- SSH tunnel via environment: `SSH_HOST`, `SSH_PORT`, `SSH_USER`, `SSH_PASSWORD`, `SSH_KEY`, `SSH_PASSPHRASE`

### 3. Command-Line Arguments
- `--dsn`: Database connection string (single database; cannot be combined with TOML config)
- `--transport`: `stdio` (default) or `http` for streamable HTTP transport (endpoint: `/mcp`)
- `--port`: HTTP server port (default: 8080)
- `--host`: HTTP bind host (default: `0.0.0.0`; env `DBHUB_HOST`)
- `--allowed-hosts`: Comma-separated extra hostnames accepted in the HTTP `Host`/`Origin` headers, for DNS-rebinding protection (env `DBHUB_ALLOWED_HOSTS`). Loopback is always allowed; on a wildcard bind (`0.0.0.0`/`::`) this machine's hostname and IPs are auto-allowed so local/by-IP access needs no config. Set the flag for other names (e.g. a reverse-proxy/public DNS name); use `*` to disable the check when fronted by your own auth/proxy. See `buildAllowedHosts`/`getSelfHosts` in `src/utils/cross-origin.ts`.
- `--auth-token`: Comma-separated bearer token(s) required on every HTTP request via `Authorization: Bearer <token>` (env `DBHUB_AUTH_TOKEN`). Unset by default (no auth); configuring a token is itself the opt-in — there is no separate enforcement flag. These are operator tokens: each reaches every tool (but those with a bound parameter), the Workbench and `/api/*`, whatever the TOML access sections say, and a principal's token must not be one of them. A comma-separated list supports zero-downtime rotation (add the new token, redeploy, drop the old one). `/healthz` is exempt. Not OAuth — shared secrets, compared as SHA-256 digests in constant time against every operator and principal token with no early exit; see `resolveCaller` in `src/utils/auth-token.ts`; which routes ask for a token is tested end to end in `src/__tests__/http-auth.integration.test.ts`.
- `--oracle-thick`: Run node-oracledb in Thick mode (env `DBHUB_ORACLE_THICK`; needs Oracle Instant Client), for servers that require Native Network Encryption. Process-wide, so a server setting rather than a source option; see `oracleThick` in `src/config/cli-options.ts`. TLS/wallet source options are rejected in Thick mode.
- `--config`: Path to TOML configuration file
- `--demo`: Use bundled SQLite employee database
- `--readonly` / `--max-rows` (and the `READONLY` / `MAX_ROWS` environment variables): removed. Using one exits at startup with a pointer to the TOML `[[tools]]` `readonly` / `max_rows` settings — see `REMOVED` in `src/config/cli-options.ts`
- SSH tunnel options: `--ssh-host`, `--ssh-port`, `--ssh-user`, `--ssh-password`, `--ssh-key`, `--ssh-passphrase`, `--ssh-agent`
- Documentation: https://dbhub.ai/docs/config/command-line

### Configuration Priority Order

**Database sources** come from either a TOML file (`--config`) or a DSN. TOML defines
sources for one or more databases; a DSN configures exactly one, so `--config` and
`--dsn` together throw — see `resolveSourceConfigs` in `src/config/env.ts`.

The guard is deliberately limited to the `--dsn` flag. `DSN` and `DB_*` environment
variables (exported or from `.env`) are left alone because TOML `${VAR}` interpolation
reads them: `dsn = "${DSN}"` is a supported way to keep credentials out of the file.

Without `--config`, the DSN is resolved in this order:
1. `--dsn` command-line argument
2. `DSN` environment variable
3. Individual `DB_*` environment variables
4. `.env` files (`.env.local` in development, `.env` in production)

**Server options** are declared in `OPTIONS` in `src/config/cli-options.ts`.
Parse the command line once at startup. Resolve each option when needed, in order of
CLI flag, environment variable, then default. The environment includes values from
`.env` only when source selection loaded it. TOML loads it before interpolation.
A complete DSN or set of exported database parameters skips file loading on the
single-source path. Reload reads the same TOML path the server started watching.

## Database Connectors

- Define each database in `src/connectors/databases.ts`. Implement the connector in `src/connectors/{db-type}/index.ts`.
- Implement `Connector` from `src/connectors/interface.ts`. Parse the DSN in a function that returns the driver’s configuration type.
- Add a literal dynamic import returning the connector class to `CONNECTOR_LOADERS` in `src/utils/module-loader.ts`. The class must declare its engine as a literal `readonly id` and take the source ID in its constructor. Each connection attempt gets a fresh instance.
- Value formats: what a tool returns for a date, a timestamp (with or without a timezone), a time, a large integer and binary is one contract across engines, written in `docs/docs/tools/execute-sql.mdx` ("Value Formats") and checked for every connector by `createValueFormatTests` in `src/connectors/__tests__/shared/integration-test-base.ts`, with the host in two timezones. Each integration test supplies the engine's literals in `valueFormat.expressions`; put the exact values for documented exceptions in `valueFormat.knownGaps`. Convert dates at the driver's hook (`postgres/type-parsers.ts`, the shared MySQL/MariaDB `castMySQLColumn`, Oracle `fetchTypeHandler`).
- Connect stalls: a server that stops answering while a source connects must fail the connect at `connection_timeout` as `SOURCE_UNREACHABLE`, with no rejection left unhandled and no connection left open (a source is retried by every call, so each one left behind adds up on the server). `src/connectors/__tests__/connect-stall.test.ts` runs every network driver against a listener that never speaks (no database needed; its table is keyed by connector type, so a new one fails `pnpm run typecheck` until it has a row), and MongoDB against a fake server that answers the handshake and never the ping. `describeConnectStall` in `src/connectors/__tests__/shared/connect-stall.ts` runs the same against the real server through a proxy that goes quiet partway; each integration test lists the points in `connectStall.stallAt` (text the client sends in the clear, or a count of client packets; `0` withholds the client's first packet, which on MySQL and MariaDB is the login the server's greeting asked for). Both count the sockets the client still has open and check that it closed them before the test's server or proxy closes anything: closing the proxy first ends whatever the connect left behind and hides it. The count is taken from the client's own sockets (`clientSocketsTo`, which watches `net.Socket.connect`), and the test server never closes its end (`allowHalfOpen`), as a server that has gone quiet does not: a client that only ended its side of a connection sends the same FIN as one that closed it, and keeps the socket. An engine whose `connect()` runs an init script names one in `connectStall.initScript`, and every stall is run again with it. An integration test that lists the shared suites one by one (ClickHouse) has to call `createConnectStallTests()` itself. Oracle Thin stops its timeout at listener acceptance and the pool waits for login before it can close. `withLoginTimeout` tracks the sockets opened in that pool's async context through the first query and destroys them on timeout, before any init script. A connector should end such a connect itself and say what it was waiting for (MySQL's `readServerIdentity`, MariaDB's `checkFirstConnection`, MongoDB's ping deadline), closing what it opened; the manager's limit is the backstop, and it can only call `disconnect()`, which closes nothing a `connect()` still holds in a local variable. A driver with no connect timeout of its own gets `DEFAULT_CONNECTION_TIMEOUT_SECONDS` (PostgreSQL through a client class, because the pool's `connectionTimeoutMillis` also limits the wait for a free connection; Oracle; ClickHouse's probe). MongoDB's connection string can turn the driver's limits off (`serverSelectionTimeoutMS=0`, `connectTimeoutMS=0`) or set them longer; without a `connection_timeout` those are replaced by the default and shorter ones kept, and a socket's limit is kept within server selection's, because closing the client leaves a handshake under way to run out its own time (`createMongoClient` in the connector). The limits are read from the driver, which is built once to parse the string (`new MongoClient(dsn).options`, which opens nothing): do not read the options from the string here, the driver percent-decodes their names and takes `0.5` for 0. `mongodb-connect-limits.test.ts` checks the options the client ends up with, and `connect-stall.test.ts` shortens the default for the connectors to run those cases twice each. An error a connector ends a connection with can be rewritten by the driver: mysql2 assigns `HANDSHAKE_SSL_ERROR` to whatever ends a connection while TLS is negotiating, so `LoginDeadline`'s `ETIMEDOUT` is a property that keeps its value (`mysql-login-deadline.test.ts` runs the real driver against a greeting that offers TLS).
- Session state: the tools of a source share its connections and nothing resets a session between calls. `createSessionStateTests` (same file) runs each entry of the engine's `sessionState` through a real `execute_sql`, read-only and writable, on a source opened as one a writable tool shares: a read-only tool must leave nothing for a later call, and `leftByWritableTool` records what a writable one leaves. An entry gives `changed`, the value its `read` returns on a changed session, and the tests compare the values read. Reads are sent 16 at once so they reach every pooled connection. A state a read-only tool can still set goes in the entry's `knownGap` (the test then requires it) and in the table under "Callers of one source share its connections" in `docs/docs/config/access-control.mdx`; today that is MySQL/MariaDB user variables and `LAST_INSERT_ID(n)`, and `setseed()` on PostgreSQL and DuckDB (`createRandomSeedTest`). A user variable holds whatever a query stored in it, so it can carry one caller's data to the next: the docs recommend separate sources for callers that need session isolation, read-only ones included. An entry's `change` must differ from what the suite's own connection starts with (SQL Server connects to `master`, so its case is `USE tempdb`; the test fails when a new session already reads `changed`). On SQL Server a `USE` outlasts the call though the driver sends `sp_executesql`, so the docs say to qualify names with the database there, as on MySQL and MariaDB. Its 2019 image does not start on an ARM host: to run the suite there, swap in `mcr.microsoft.com/azure-sql-edge` for the run. A new SQL connector lists the session state its engine has.
- Give the engine its read-only rules in `src/utils/read-only-rules.ts` and a cell in every row of `src/utils/__tests__/read-only-matrix.test.ts` (attacks × engines); both are typed so that a missing entry fails `pnpm run typecheck`. A new way around read-only mode is a new row there. Splitting goes through `splitSQLStatements`, so the check sees what the connector sends (on MySQL and MariaDB through `readMySQLBatch`, which both the check and the connector call)
- Shared connector code — reuse it rather than re-implementing per connector:
  - `src/connectors/mysql-family-connector.ts`: base class for MySQL and MariaDB (introspection, health check, and `executeStatements`, the split → row-cap → run → per-statement result-set flow). `readMySQLBatch` uses Omni's splitter across SQL modes. Omni also supplies token ranges for placeholders and tagging and ASTs for classification and row limits. Keep the access rules in DBHub. If session modes disagree on statement boundaries, read-only calls fail closed and writable calls send the batch as written. A routine definition is kept intact. The connector caps results locally when Omni cannot safely rewrite the SQL or a `CALL` returns extra result sets. Tests: `src/utils/__tests__/mysql-batch.test.ts`, `mysql-family-statements.test.ts`, and "statements of a batch" in `shared/mysql-family-suite.ts`. Only what differs by driver stays in the subclasses: pool setup, how a query is issued and timed out, and how a timed-out connection is discarded. MySQL's `connect()` reads the server's version on a connection of its own, opened and closed before the pool is created (`readServerIdentity`), each statement under `connection_timeout` (mysql2's 10 s when unset): mysql2 has no timer on an open connection. The login has the same limit on every connection of the source, that one and each the pool opens later, through `LoginDeadline` (`src/connectors/mysql/login-deadline.ts`): mysql2 drops its connect timer at the server's greeting, and a pool connection cannot be reached until it is logged in (`pool.end()` only queues a quit behind the login), so one stalled there held its pool slot for good. The connector opens the sockets itself (mysql2's `stream` option) and destroys one whose login is not reported done in time, which mysql2 takes as a network failure: the pool drops the connection and the next request opens another. The statements a new pool connection is sent ahead of its caller's first (`max_execution_time`, `CONNECTION_ID()`, the session settings) go through `setUpEveryConnection`, which gives the connection the same time again to answer them (`LoginDeadline.settingUp`): a statement's own mysql2 `timeout` starts only when it is the one being sent, so a caller's statement queued behind a setup statement the server never answered waited for good, and `pool.end()` with it. Add a setup statement to that list, not as a 'connection' listener of its own. A connection given up on is closed with `closeSocket` / `discardConnection`, not mysql2's `destroy()`, which only ends the client's side and waits for the server to close its own. The source's `[sources.session]` statement runs there first, so a setting the server rejects fails the connect. `@@version_comment` is best effort only for an error the server answered with (it carries a `sqlState`); a connection that fails under it fails the connect. Tests that mock `mysql2/promise` also mock `mysql2` with `fakeMysqlProbe` (`src/connectors/__tests__/shared/fake-mysql-probe.ts`). MariaDB's `connect()` opens and closes one connection before it creates the pool (`probeConnection`): the driver's pool, left to make the first connection itself, retries for its 10 s `acquireTimeout` (ten logins on a wrong password) and then reports a "pool timeout" in place of the reason. The pool's first connection and the `SELECT 1` on it each have `connection_timeout` (the driver's 1 s when unset) (`checkFirstConnection`): a pool whose connections fail answers a request only after its 10 s `acquireTimeout`, the driver has no client-side timer on an open connection, and one that timed out is destroyed, not released. `query_timeout` is set per connection through `initSql` (`SET max_statement_time`), which the driver waits for inside its connect. Do not use the driver's `queryTimeout` option: it sends the same statement without waiting and rejects a promise nothing holds when that connection closes first, which ends the process (the integration tests under "a server that stops answering after the login" check this). JSON columns reach `castMySQLColumn` through `isDataTypeFormatJson()`; a JSON column that falls through to the driver's own decoder loses integers above 2^53. The sibling `mysql-family-*.ts` files hold the shared catalog queries, health check and `sslmode` handling.
  - `src/connectors/sqlserver/request-helpers.ts`: parameter binding, read-only escape checks, `collectInfoMessages`, and `runRolledBack` — the always-rolled-back transaction every SQL Server read-only path (execute and `EXPLAIN ANALYZE`) goes through.
  - `src/connectors/introspection-utils.ts`: `groupIndexColumns`, for catalogs that list an index one column per row.
  - `src/utils/sql-parser.ts`: `dropCommentOnlyStatements`, applied to a split before it is counted or run, so a comment after the last `;` is not taken for a statement.
  - `src/utils/home-dir.ts`: `expandHomeDir`, the one `~/` expansion for every path option (SQLite database paths have their own rules in `sqlite-dsn.ts`).
  - `src/utils/safe-url.ts`: `SafeURL`, plus `dsnQueryEntries` for literal DSN options and `decodedQuery` for validation that needs decoded keys and all occurrences.
- DuckDB (`src/connectors/duckdb/index.ts`) embeds the engine and holds one connection per source, so calls are serialized, and no call may leave a transaction open (it is rolled back and the call fails). It speaks no protocol itself: a remote target is `ATTACH`ed by the DuckDB extension that owns its scheme, after the `init_script` (where its secrets are created). Read-only calls run in `BEGIN TRANSACTION READ ONLY` and are checked against the statement type DuckDB's parser reports; a source whose tools are all read-only (`tools_read_only` → `ConnectorConfig.readonly`, `:memory:` included — a reload ignores the marker there so data survives) is opened/attached `READ_ONLY` with `lock_configuration`, and ones reaching no remote database also get `enable_external_access = false` (irreversible per instance). `max_rows` is applied by reading the streamed result, not by `sql-row-limiter.ts`. `hasDuckdbFileReference` in `allowed-keywords.ts` catches replacement scans (`FROM 'file.csv'`, `SUMMARIZE 'x.csv'`) and file-reading functions by pattern, quoted names included. The MCPB bundle leaves the driver out (platform-native binary; `PLATFORM_NATIVE_PACKAGES` in `scripts/build-mcpb.mjs`); SSH tunnels are rejected.
- `ConnectorType` combines `SqlConnectorType` and `CommandConnectorType`. MongoDB and Redis are the two command engines. Key SQL-only tables (read-only rules, dialect scanners, parameter mapper, identifier quoter) by `SqlConnectorType` and all-engine tables (`AUTH_CODES`, default ports) by `ConnectorType` so `pnpm run typecheck` catches missing entries. SQL tool handlers narrow with `requireSqlDialect`.
- MongoDB (`src/connectors/mongodb/index.ts`) takes a `runCommand` document through `execute_command`. The loader rejects SQL tools, custom tools, `sslmode`, `init_script` and SSH tunnels for MongoDB sources.
  - `COMMANDS` in `src/utils/mongodb-command-policy.ts` declares each command's class, cursor behavior and write count label. Add an independent case to `mongodb-command-policy.test.ts` for each command. `classifyCommand` checks wrapped commands and nested operators. MongoDB has no engine-level read-only backstop, so read-only tools accept only the `read` class and deny unknown commands.
  - Values are relaxed Extended JSON both ways (`mongodb/extended-json.ts`): input wrappers are decoded only when the object has exactly that one key, because `EJSON.deserialize` drops sibling keys (`{$regex, $nin}`), and Int64 is kept exact. This departs from the "Value Formats" contract on purpose, so `createValueFormatTests` does not apply. `query_timeout` becomes `maxTimeMS` on each command (a caller's `0` or larger value is replaced); there is no client-side deadline. The one exception is the `ping` that ends `connect()`: the driver times server selection and each socket's connect but no command, so the ping has `connection_timeout` (30 s when unset) and the client is closed when it runs out. `search_objects` maps database/collection/field path onto schema/table/column, with fields inferred from a 100-document `$sample` under a 5 s limit (`mongodb/field-sample.ts`). The request trace records `find shop.orders`, never the document. `health_check` is the one opt-in tool a MongoDB source takes: `mongodb/health-check.ts` reads one `serverStatus` (connections less the check's own and the drivers' waiting `hello` monitors, which the server counts as active; `transactions.currentInactive`; WiredTiger cache pages), and a user without the `serverStatus` action gets a note, not an error. `src/utils/mongodb-dsn.ts` reads connection strings (seed lists are not URLs, so not `SafeURL`) and must not import the driver. Tests seed through the driver, not `integration-test-base`. Design and deferred work: `docs/plans/2026-12-24-mongodb-support-design.md`.
- Redis (`src/connectors/redis/index.ts`) is the second command engine (`CommandConnectorType` is `"mongodb" | "redis"`; what `execute_command` does per engine is `COMMAND_ENGINES` in `src/tools/command-engines.ts`). Scope is inspect and debug: a source is one logical database on a standalone Redis 6+ (`cluster`/`sentinel` refused from `HELLO`'s `mode`), and it has **no write mode**. `execute_command` takes the argument list and runs only the 52 commands declared in `READS` (`src/utils/redis-command-policy.ts`; subcommand is part of the name for `XINFO`/`OBJECT`/`MEMORY`/`SLOWLOG`), whatever `readonly` says, and is advertised read-only (from the command engine’s `hasWriteMode` in `src/tools/index.ts`). No engine backstop: the matrix test is `redis-command-policy.test.ts`, and `redis.integration.test.ts` checks the list against the live server's command flags. Nothing on the list subscribes, blocks or changes connection state, which is what lets one connection serve every call; keep it that way. Replies are read under `REPLY_TYPE_MAPPING` (strings as `Buffer`, integers as text, maps as flat lists) and converted in `redis/reply.ts` to the "Value Formats" contract. In `READS`, set `mapDepth: 0` for a single map or `mapDepth: 1` for a list of maps. Arguments are strings or safe integers (JSON has already rounded anything else). `max_rows` trims the nine commands marked `capped` in `READS`. Scan replies stay whole so the cursor remains valid. Connecting is one attempt (`reconnectStrategy: false`) under one deadline, shared by concurrent callers; a dropped connection reopens on the next call. A named user without a password is rejected (`parseRedisDsn`): the client sends `AUTH` only with a password, so the connection would run as `default`. `disconnect()` bumps `generation` so a reconnect that finishes after it is closed, not kept. Deduplicate SCAN keys by bytes before TYPE. Keep `SampledKey.raw` for non-UTF-8 keys so HSCAN uses their bytes. The hex string is for display only. The client's errors all have `name` "Error", so the connector renames them to their class for `error-classifier.ts`. `search_objects` lists key namespaces from a 10,000-key `SCAN` sample (`redis/namespace-sample.ts`, kept 30 s; each search reads through `connector.beginSearch()`, a view pinned to one sample, so its names, counts and fields agree), and a failed sample (`SCAN` or `HSCAN`) is an error, not an empty result (`rethrowSampleFailure` in `search-objects.ts`). The loader rejects SQL tools, `health_check`, custom tools, `sslmode` (use `rediss://`), `query_timeout`, `init_script` and SSH tunnels. Valkey works through this connector unchanged (`redis://`; listed under Compatible databases, checked by hand, not in CI), so keep server-facing error messages from assuming the server is Redis. `src/utils/redis-dsn.ts` must not import the driver. Design and deferred work: `docs/plans/2026-12-24-redis-support-design.md`.
- ClickHouse (`src/connectors/clickhouse/`) sends one stateless HTTP request per statement. In `index.ts`, keep the client available to `disconnect()` throughout setup so a connection timeout can close a stalled probe. `profile.ts` checks which settings the user can send. `request.ts` applies the permitted `readonly`, `query_timeout` (`max_execution_time`), session settings and statement tags, and bounds the whole request with a client deadline. `response.ts` enforces `max_rows` while streaming, preserves exact numbers and handles errors after rows have arrived.
- DSN Examples:
  - PostgreSQL: `postgres://user:password@localhost:5432/dbname?sslmode=disable`
  - MySQL: `mysql://user:password@localhost:3306/dbname?sslmode=disable`
  - MariaDB: `mariadb://user:password@localhost:3306/dbname?sslmode=disable`
  - SQL Server: `sqlserver://user:password@localhost:1433/dbname?sslmode=disable`
  - SQL Server (named instance): `sqlserver://user:password@localhost:1433/dbname?instanceName=ENV1`
  - SQL Server (NTLM): `sqlserver://user:password@localhost:1433/dbname?authentication=ntlm&domain=MYDOMAIN`
  - Oracle: `oracle://user:password@localhost:1521/FREEPDB1` (path is the service name; `?sid=ORCL` for a SID; `sslmode=require`/`verify-full` switch to TCPS)
  - ClickHouse: `clickhouse://user:password@localhost:8123/dbname` (the HTTP interface; `sslmode=require`/`verify-full` switch to HTTPS and default the port to 8443, as on ClickHouse Cloud)
  - MongoDB: `mongodb://user:password@localhost:27017/dbname`, a seed list (`mongodb://a:27017,b:27017/dbname?replicaSet=rs0`) or `mongodb+srv://`, passed to the driver as written
  - Redis: `redis://user:password@localhost:6379/0` (path is the logical database; `rediss://` for TLS)
  - DuckDB: `duckdb:///path/to/db.duckdb`, `duckdb:///:memory:`, or `duckdb://<scheme>:<target>` for anything DuckDB's own `ATTACH` opens (`quack:host:9494?token=...` Quack protocol, `s3://`/`https://` database files read-only, `ducklake:`) — forms in `src/utils/duckdb-dsn.ts`; MotherDuck `md:` is rejected (its extension blocks on an interactive browser sign-in without a token)
  - SQLite: `sqlite:///path/to/database.db` (absolute), `sqlite:///./database.db` (relative: to the working directory, or to the config file when set in TOML) or `sqlite:///:memory:` — all forms and their resolution live in `src/utils/sqlite-dsn.ts`
- MySQL public key retrieval: without TLS, `caching_sha2_password` (the default from MySQL 8.0) encrypts the password with the server's RSA key for a login the server checks in full, and mysql2 (3.26.0 and later) does not ask a server for that key unless told to, since nothing verifies it. DBHub keeps that default. `allowPublicKeyRetrieval` (a TOML field or a DSN option, MySQL only, resolved by `mysqlOptions` in `src/connectors/mysql/options.ts` as `sqlServerOptions` does its own) turns it on. `explainPublicKeyRefusal` restates the driver's error in terms of a source (a TLS `sslmode`, naming `verify-full` first because `require` accepts any certificate and so does not stop someone posing as the server, or the option), on `connect()` and on a pool connection opened later; the error is left unclassified so that its message, which is the advice, reaches the caller. A server remembers a password it has checked in full and answers later logins without its key, so the integration tests of this give each case an account the server has not seen, and the suite's own DSN opts in (`connectionUri` in `mysql.integration.test.ts`). `package.json` asks for mysql2 `^3.27.0` so that an npm install, which takes the newest release in range and not the locked one, cannot run a driver older than the one CI tests.
- SSL modes: `sslmode=disable` (no SSL), `sslmode=require` (SSL without cert verification), `sslmode=verify-ca` (PostgreSQL, MySQL and MariaDB, CA verification), `sslmode=verify-full` (every SQL network database, CA + hostname verification; MongoDB takes its own `tls` options and rejects `sslmode`). See `src/utils/dsn-ssl.ts` for mode validation and PostgreSQL, MySQL and MariaDB TLS options. `src/connectors/postgres/ssl-pems.ts` reads certificates at startup and on each new pool connection. On PostgreSQL, use `sslrootcert` to specify CA certificate path for verify modes. PostgreSQL client certificate auth: `sslcert` + `sslkey` (PEM, unencrypted, both required; `sslmode` must be `require`, `verify-ca` or `verify-full` — `disable` or unset is rejected) in the DSN or TOML source.

## Testing Approach

For detailed guidance on running and troubleshooting tests, refer to the [testing skill](.claude/skills/testing/SKILL.md). This skill is automatically activated when working with tests, test failures, or Docker/database container issues.

Key points:
- Unit tests for individual components and utilities
- Integration tests using Testcontainers for real database testing
- All connectors have comprehensive integration test coverage
- Test specific databases: `pnpm test src/connectors/__tests__/{db-type}.integration.test.ts`
- SSH tunnel tests: `pnpm test:unit manager.test.ts ssh-`

## SSH Tunnel Support

DBHub supports SSH tunnels for secure database connections through bastion hosts:

- Configuration via command-line options: `--ssh-host`, `--ssh-port`, `--ssh-user`, `--ssh-password`, `--ssh-key`, `--ssh-passphrase`, `--ssh-agent`, `--ssh-host-key-fingerprint`
- Configuration via environment variables: `SSH_HOST`, `SSH_PORT`, `SSH_USER`, `SSH_PASSWORD`, `SSH_KEY`, `SSH_PASSPHRASE`, `SSH_AUTH_SOCK`, `SSH_HOST_KEY_FINGERPRINT`
- SSH config file support: Automatically reads from `~/.ssh/config` when using host aliases
- `src/config/ssh.ts` merges host aliases with source settings. `src/utils/ssh-auth.ts` prepares ssh2 credentials for each hop. `src/utils/ssh-tunnel.ts` manages connections and forwarding.
- SSH config parsing in `src/utils/ssh-config-parser.ts` using the `ssh-config` library
- Automatic tunnel establishment when SSH config is detected
- Support for password, key-based, and SSH agent authentication (agent via `--ssh-agent`, TOML `ssh_agent`, or `SSH_AUTH_SOCK`, offered to every hop after any explicit password/key; makes `ssh_password`/`ssh_key` optional)
- A key picked up from `~/.ssh/config` that ssh2 cannot parse (e.g. encrypted, no passphrase) is skipped when a password or agent is available (`privateKeyDiscovered` in `SSHTunnelConfig`); an explicitly configured key never is
- Default SSH key detection (tries `~/.ssh/id_rsa`, `~/.ssh/id_ed25519`, etc.)
- Optional host key pinning (`--ssh-host-key-fingerprint`, TOML `ssh_host_key_fingerprint`, `SSH_HOST_KEY_FINGERPRINT`): SHA256 fingerprints parsed by `src/utils/ssh-host-key.ts`, checked by the ssh2 `hostVerifier` for the target host only (not jump hosts); without a pin any key is accepted and its fingerprint logged. `src/utils/__tests__/ssh-tunnel-lifecycle.test.ts` runs the check against a real in-process ssh2 server
- Tunnel lifecycle managed by `ConnectorManager`

## Spec-driven and table-driven code

- When several cases follow the same steps, declare what varies in a typed table beside the code that uses it. Put related facts in the same entry. For example, `src/tools/builtin-tools.ts` declares each tool once for MCP and the Workbench.
- Derive names and types from the table when it defines the set of cases, as in `src/connectors/databases.ts`. When the set already exists, use `Record<ConnectorType, Rule>` or `satisfies Record<ConnectorType, Rule>` so adding a connector exposes missing decisions at typecheck time.
- Keep entries short. Refer to named functions for exceptions and keep ordered work such as connection setup, rollback and cleanup explicit. A simple conditional is fine when a table adds no clarity.
- Use `it.each` for cases that differ only in input and expected output. Write expectations independently of the implementation. For cross-engine rules, follow `src/utils/__tests__/read-only-matrix.test.ts` and give each engine a case or a reason it does not apply.

## Code Style

- TypeScript with strict mode enabled
- ES modules with `.js` extension in imports
- Group imports: Node.js core modules → third-party → local modules
- Use camelCase for variables/functions, PascalCase for classes/types
- Include explicit type annotations for function parameters/returns
- Use try/finally blocks with DB connections (always release clients)
- Prefer async/await over callbacks and Promise chains
- Format error messages consistently
- Use parameterized queries for DB operations
- Validate inputs with zod schemas
- Include fallbacks for environment variables
- Use descriptive variable/function names
- Keep functions focused and single-purpose
