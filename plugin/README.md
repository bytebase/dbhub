# DBHub Plugin for Claude Code, Codex, and OpenCode

The [DBHub](https://dbhub.ai) plugin gives Claude Code, Codex, and OpenCode read-only access to a [supported database](https://dbhub.ai/docs/supported-databases).

Claude Code reads `.claude-plugin/plugin.json` and `.mcp.json`. Codex reads `.codex-plugin/plugin.json` and `mcp.codex.json`. OpenCode loads `package.json`, `opencode.ts`, and `opencode-data.ts`. See the setup guides for [Claude Code](https://dbhub.ai/docs/claude-code-plugin), [Codex](https://dbhub.ai/docs/codex-plugin), and [OpenCode](https://dbhub.ai/docs/opencode-plugin).

## What's included

- **MCP server**: registers `dbhub` (via `npx @bytebase/dbhub`, pinned to this plugin's version) exposing two tools: `execute_sql` and `search_objects`.
- **Setup skill** (`dbhub:setup` in Claude Code/Codex, `dbhub-setup` in OpenCode): skill that helps you build the connection string, troubleshoot connection failures, and graduate to a multi-database TOML config when needed.
- **Explore skill** (`dbhub:explore` in Claude Code/Codex, `dbhub-explore` in OpenCode): teaches the agent the token-efficient progressive-disclosure workflow for exploring schemas (`names` → `summary` → `full`).

## Installation

### Claude Code

Inside Claude Code (the repo doubles as a plugin marketplace via `.claude-plugin/marketplace.json`):

```
/plugin marketplace add bytebase/dbhub
/plugin install dbhub@dbhub
```

For development on the plugin itself, load it from a checkout instead: `claude --plugin-dir ./plugin`.

Claude Code prompts for your database connection string (DSN) on install and stores it in secure storage, e.g. `postgres://user:password@localhost:5432/dbname` — run `/dbhub:setup` for help building one. To change it later, open `/plugin` → dbhub → configuration.

### Codex

The repo is also a Codex marketplace (`.agents/plugins/marketplace.json`):

```bash
codex plugin marketplace add bytebase/dbhub
codex plugin add dbhub@dbhub
```

Codex has no install-time prompt, so the plugin reads the DSN from the `DBHUB_DSN` environment variable of the environment Codex starts in — e.g. `export DBHUB_DSN="postgres://user:password@localhost:5432/dbname"` in your shell profile. For development, add a checkout as a local marketplace: `codex plugin marketplace add /path/to/dbhub`.

### OpenCode

Add your connection string to the environment OpenCode starts from — e.g. `export DBHUB_DSN="postgres://user:password@localhost:5432/dbname"` in your shell profile. If OpenCode is already running, run `opencode service restart` so its background server picks up the variable, then install the plugin:

```bash
opencode plugin add 'github:bytebase/dbhub#main::path:plugin'
```

Open `/mcps` inside OpenCode to confirm `dbhub` is connected. For development on the plugin itself, load the checkout directly from `opencode.jsonc` at the repo root:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["./plugin"]
}
```

## Read-only by design

Like the [MCPB bundle](https://dbhub.ai/docs/mcpb), this plugin ships a fixed read-only configuration (`dbhub.toml`): mutating statements are rejected by the SQL classifier, the database session is set read-only at the engine level, and results are capped at 1000 rows. Pair it with a least-privilege, read-only database account.

Need write access, multiple databases, SSH tunnels, or custom tools? Register DBHub directly with your own [TOML config](https://dbhub.ai/docs/config/toml) instead:

```bash
# Claude Code
claude mcp add dbhub -- npx -y @bytebase/dbhub@latest --transport stdio --config /path/to/dbhub.toml

# Codex
codex mcp add dbhub -- npx -y @bytebase/dbhub@latest --transport stdio --config /path/to/dbhub.toml

# OpenCode
opencode mcp add dbhub -- npx -y @bytebase/dbhub@latest --transport stdio --config /path/to/dbhub.toml
```

## Requirements

- Node.js >= 22.5.0 (`npx` fetches the `@bytebase/dbhub` package on first launch)
- OpenCode V2 (for the OpenCode plugin)
