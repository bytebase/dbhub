<p align="center">
<a href="https://code.claude.com/docs/en/mcp#example-query-your-postgresql-database"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/featured-by-claude-code-dark.svg" /><source media="(prefers-color-scheme: light)" srcset="docs/images/featured-by-claude-code-light.svg" /><img alt="Featured in the official Claude Code docs — read the DBHub example" src="docs/images/featured-by-claude-code-light.svg" width="280" height="64" /></picture></a>
</p>

<p align="center">
<a href="https://dbhub.ai/" target="_blank">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/connectivity-dark.svg">
  <img src="docs/images/connectivity-light.svg" width="800" alt="DBHub connects MCP clients such as Claude Code, Codex, and Cursor to databases including PostgreSQL, MySQL, TiDB, DuckDB, MongoDB, and Redis through one endpoint.">
</picture>
</a>
</p>

DBHub is a minimal MCP server that connects agents and applications to multiple databases through one endpoint. By default, clients get two tools to explore schemas and run SQL.

Built by the team behind [Bytebase](https://www.bytebase.com/?utm_source=dbhub&utm_medium=referral&utm_campaign=readme).

- See [Supported Databases](https://dbhub.ai/docs/supported-databases) for connectors, tested versions, and example connection strings.
- Configure multiple sources, SSH tunnels, TLS, and query limits in [`dbhub.toml`](https://dbhub.ai/docs/config/toml).

<p align="center">
 <img src="docs/images/community-logo-wall.png" alt="Our community includes developers from 30 companies and 10 universities, including Microsoft, NVIDIA, Amazon, Google, Oxford, Cornell, Duke, Tsinghua, Peking, KAIST, UBC, and Waseda." width="100%" />
</p>

## DBHub vs. MCP Toolbox

<p align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/comparison-tokens-dark.svg">
  <img src="docs/images/comparison-tokens-light.svg" width="352" alt="DBHub uses 93% fewer tool-definition tokens (261 vs. 3,901 for MCP Toolbox).">
</picture>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/comparison-downloads-dark.svg">
  <img src="docs/images/comparison-downloads-light.svg" width="352" alt="DBHub had 2,260,826 npm downloads vs. 224,782 for MCP Toolbox in the 30 days ending Dec 20, 2026.">
</picture>
</p>

## Use Cases

- Explore schemas and debug queries from your editor.
- Expose a parameterized report as a [custom tool](https://dbhub.ai/docs/tools/custom-tools) without granting arbitrary SQL access.
- Troubleshoot production issues with read-only queries, row limits, and timeouts.
- Share one HTTP server with your team. Each person, AI agent, and service gets its own token and [only the tools you grant it](https://dbhub.ai/docs/config/access-control).

> For read-only access, use a least-privilege database account. [Read-only mode](https://dbhub.ai/docs/config/read-only-mode) adds a guardrail and cannot replace database permissions.

## MCP Tools

- **[execute_sql](https://dbhub.ai/docs/tools/execute-sql)**: Execute SQL queries with transaction support and safety controls
- **[execute_command](https://dbhub.ai/docs/tools/execute-command)**: Run database commands on [MongoDB](https://dbhub.ai/docs/supported-databases#mongodb) and read commands on [Redis](https://dbhub.ai/docs/supported-databases#redis), in place of `execute_sql`
- **[search_objects](https://dbhub.ai/docs/tools/search-objects)**: Search and explore database schemas, tables, columns, indexes, and procedures with progressive disclosure
- **[explain_sql](https://dbhub.ai/docs/tools/explain-sql)** (opt-in): Show a query's execution plan without running it
- **[health_check](https://dbhub.ai/docs/tools/health-check)** (opt-in): Report connection pool state and buffer cache hit ratio
- **[Custom Tools](https://dbhub.ai/docs/tools/custom-tools)**: Define reusable, parameterized SQL operations in your `dbhub.toml` configuration file

## Workbench

DBHub includes a [built-in web interface](https://dbhub.ai/docs/workbench/overview) for interacting with your database tools. It provides a visual way to execute queries, run custom tools, and view request traces without requiring an MCP client.

<table>
  <tr>
    <td colspan="2">
      <strong>Workbench overview</strong><br /><br />
      <a href="docs/images/workbench/workbench.webp"><img src="docs/images/workbench/workbench.webp" alt="DBHub Workbench showing connection details and available tools" width="100%" /></a>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Execute SQL</strong><br /><br />
      <a href="docs/images/workbench/execute-sql.webp"><img src="docs/images/workbench/execute-sql.webp" alt="SQL editor showing an employee query and its results" width="100%" /></a>
    </td>
    <td width="50%" valign="top">
      <strong>Request traces</strong><br /><br />
      <a href="docs/images/workbench/request-trace.webp"><img src="docs/images/workbench/request-trace.webp" alt="Recent SQL requests with execution times and client details" width="100%" /></a>
    </td>
  </tr>
</table>

## Installation

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/images/employee-demo.png">
  <img src="docs/images/employee-demo.gif" width="100%" alt="Scripted DBHub demo showing how filtering salary history by to_date = '9999-01-01' returns 802 current salaries.">
</picture>

```bash
npx @bytebase/dbhub@latest --transport http --port 8080 --dsn "postgres://user:password@localhost:5432/dbname?sslmode=disable"
```

For Claude Code, install the [plugin](https://dbhub.ai/docs/claude-code-plugin):

```
/plugin marketplace add bytebase/dbhub
/plugin install dbhub@dbhub
```

For Codex, install the [plugin](https://dbhub.ai/docs/codex-plugin) (reads the connection string from `DBHUB_DSN`):

```bash
codex plugin marketplace add bytebase/dbhub
codex plugin add dbhub@dbhub
```

For OpenCode, install the [plugin](https://dbhub.ai/docs/opencode-plugin) (reads the connection string from `DBHUB_DSN`):

```bash
opencode plugin add 'github:bytebase/dbhub#main::path:plugin'
```

Also available as:

- [Docker image](https://dbhub.ai/docs/installation#docker)
- [MCP Bundle](https://dbhub.ai/docs/mcpb) (one-click install, read-only)

See the [Installation Guide](https://dbhub.ai/docs/installation) for client setup and [Command-Line Options](https://dbhub.ai/docs/config/command-line) for server flags.

## Replacing `@modelcontextprotocol/server-postgres`

The reference PostgreSQL MCP server, `@modelcontextprotocol/server-postgres`, is archived and marked deprecated on npm ("Archived and unmaintained; no security guarantees"). DBHub is a maintained replacement. Swap the package and pass the connection string with `--dsn`; an existing `postgresql://` URL works unchanged.

Before:

```json
{
  "mcpServers": {
    "postgres": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost/mydb"]
    }
  }
}
```

After:

```json
{
  "mcpServers": {
    "dbhub": {
      "command": "npx",
      "args": ["-y", "@bytebase/dbhub@latest", "--dsn", "postgresql://localhost/mydb"]
    }
  }
}
```

The old server only ran read-only queries. With `--dsn` alone, DBHub's `execute_sql` can also write. To keep it read-only, point `--config` at a TOML file that sets `readonly = true`. The [replacement guide](https://dbhub.ai/blog/modelcontextprotocol-server-postgres-alternative) has that config and the other differences.

## Development

Use Node.js >= 22.5.0 and pnpm. Unit tests can run without Go or Docker. On the first run without Go, DBHub downloads the [MySQL and MariaDB parser](omni/README.md) built by CI, verifies its checksum and caches it. Integration tests require Docker.

```bash
# Install dependencies
pnpm install

# Run unit tests
pnpm test:unit

# Include integration tests with Docker running
pnpm test

# Run in development mode
pnpm dev

# Build and run for production
pnpm build && pnpm start --transport stdio --dsn "postgres://user:password@localhost:5432/dbname"
```

If you start development with a MySQL or MariaDB source before running tests or a build, run `pnpm build:omni` once.

See [Testing](.claude/skills/testing/SKILL.md) and [Debug](https://dbhub.ai/docs/config/debug).

See the [branding guide](BRANDING.md) for logo assets, the Zinc color theme, and the asset sync workflow.

## Contributors

<a href="https://github.com/bytebase/dbhub/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=bytebase/dbhub" />
</a>

<p align="left">
<a href="https://glama.ai/mcp/servers/bytebase/dbhub"><img src="https://glama.ai/mcp/servers/bytebase/dbhub/badges/score.svg" alt="bytebase/dbhub MCP server on Glama" /></a>
</p>

## Star History

<a href="https://www.star-history.com/?repos=bytebase%2Fdbhub&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=bytebase/dbhub&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=bytebase/dbhub&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=bytebase/dbhub&type=date&legend=top-left" />
 </picture>
</a>
