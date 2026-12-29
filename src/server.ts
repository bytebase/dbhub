import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import { McpServer, createMcpHandler, type McpRequestContext } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { toNodeHandler } from "@modelcontextprotocol/node";
import express from "express";

import { ConnectorManager } from "./connectors/manager.js";
import { DATABASES, type ConnectorType } from "./connectors/databases.js";
import { loadConnectors } from "./utils/module-loader.js";
import type { Config } from "./config/live.js";
import type { SourceConfig } from "./types/config.js";
import { reloadConfig } from "./config/reload.js";
import { describeAccess, digestToken } from "./access/grants.js";
import { CliOptions } from "./config/cli-options.js";
import { resolveSourceConfigs } from "./config/env.js";
import { registerTools } from "./tools/index.js";
import { listSources, getSource } from "./api/sources.js";
import { listRequests } from "./api/requests.js";
import { generateStartupTable, buildSourceDisplayInfo } from "./utils/startup-table.js";
import { getToolsForSource } from "./api/tools.js";
import { startConfigWatcher } from "./utils/config-watcher.js";
import { validateOrigin, buildAllowedHosts, getSelfHosts, ALLOW_ANY_HOST } from "./utils/cross-origin.js";
import { authStartupLine, bearerAuth, operatorsOnly } from "./utils/auth-token.js";
import { configureHttpKeepAlive } from "./utils/http-keep-alive.js";
import { bracketIPv6 } from "./utils/safe-url.js";
import { setApplicationVersion } from "./utils/app-identity.js";
import { fatalErrorText } from "./utils/error-text.js";
import { setStdioClientInfoProvider } from "./utils/client-identifier.js";

export const SERVER_NAME = "DBHub MCP Server";
export const SERVER_VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
setApplicationVersion(SERVER_VERSION);

export function generateBanner(version: string, modes: string[] = []): string {
  const modeText = modes.length ? ` [${modes.join(" | ")}]` : "";
  return `
 _____  ____  _   _       _     
|  __ \\|  _ \\| | | |     | |    
| |  | | |_) | |_| |_   _| |__  
| |  | |  _ <|  _  | | | | '_ \\ 
| |__| | |_) | | | | |_| | |_) |
|_____/|____/|_| |_|\\__,_|_.__/ 
                                
v${version}${modeText} - Minimal Database MCP Server
`;
}

export async function main(): Promise<void> {
  try {
    const available = await loadConnectors();
    const args = new CliOptions();
    const input = await resolveSourceConfigs(args);
    if (!input) missingConfiguration(available);

    const { source, configPath, ...file } = input;
    console.error(`Configuration source: ${source}`);

    // Resolve even for lazy sources so an invalid driver mode fails at startup.
    const oracleThick = args.resolve("oracle-thick");
    const manager = new ConnectorManager(oracleThick.value);
    if (oracleThick.value) {
      console.error(`Oracle Thick mode enabled (${oracleThick.source}); requires Oracle Instant Client`);
    }

    // On both transports, a principal's token must differ from every operator token.
    const auth = args.resolve("auth-token");
    try {
      await manager.start({ ...file, operatorTokens: auth.value });
    } catch (error) {
      // Connect failures after publication were already logged by the manager.
      if (manager.configIfLive) process.exit(1);
      throw error;
    }

    // Watch only the file selected at startup. --demo takes precedence over --config.
    const stopWatching = configPath
      ? startConfigWatcher(configPath, () => reloadConfig(manager, configPath, auth.value))
      : undefined;
    if (stopWatching) process.once("exit", stopWatching);

    const transport = resolveTransport(args);
    logStartup(manager.config, file.sources, args.get("demo"));
    if (transport.type === "http") {
      startHttp(manager, transport, auth);
    } else {
      startStdio(manager, stopWatching);
    }
  } catch (error) {
    console.error(`Fatal error: ${fatalErrorText(error)}`);
    process.exit(1);
  }
}

function missingConfiguration(available: ConnectorType[]): never {
  const sampleFormats = available.map(id => `  - ${id}: ${DATABASES[id].sampleDSN}`).join("\n");
  console.error(`
ERROR: Database connection configuration is required.
Please provide configuration in one of these ways (in order of priority):

1. Use demo mode: --demo (uses in-memory SQLite with sample employee database)
2. TOML config file: --config=path/to/dbhub.toml
3. Command line argument: --dsn="your-connection-string"
4. Environment variable: export DSN="your-connection-string"
5. .env file: DSN=your-connection-string

Example DSN formats:
${sampleFormats}

Example TOML config (dbhub.toml):
  [[sources]]
  id = "my_db"
  dsn = "postgres://user:pass@localhost:5432/dbname"

See documentation for more details on configuring database connections.
`);
  process.exit(1);
}

interface HttpOptions {
  type: "http";
  port: number;
  host: string;
  allowedHosts: Set<string>;
}

function resolveTransport(args: CliOptions): HttpOptions | { type: "stdio" } {
  const type = args.get("transport");
  if (type === "stdio") return { type };

  const port = args.get("port");
  const host = args.get("host");
  const allowedHosts = buildAllowedHosts(args.get("allowed-hosts"), host, getSelfHosts());
  return { type, port, host, allowedHosts };
}

function logStartup(config: Config, sources: SourceConfig[], demo: boolean): void {
  if (demo) console.error("Running in DEMO mode - using sample employee database");
  console.error(generateBanner(SERVER_VERSION, demo ? ["DEMO"] : []));

  const rows = buildSourceDisplayInfo(
    sources,
    id => getToolsForSource(id, config).map(tool => tool.readonly ? `🔒 ${tool.name}` : tool.name),
    demo
  );
  console.error(generateStartupTable(rows));
  if (config.access) {
    for (const line of describeAccess(config.access)) console.error(line);
  }
}

// Bound the lifetime of a cached tool list after a TOML reload.
const TOOLS_LIST_CACHE_TTL_MS = 300_000;

function createServer(config: Config, ctx: McpRequestContext) {
  // Only a named HTTP principal has authInfo. Operators and stdio have none.
  const principal = ctx.authInfo?.clientId;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      // A principal with no grants still needs tools/list to return an empty list.
      capabilities: { tools: { listChanged: true } },
      // Principal lists depend on live grants. Omit the hint for a zero TTL.
      cacheHints: principal === undefined
        ? { "tools/list": { ttlMs: TOOLS_LIST_CACHE_TTL_MS, cacheScope: "private" } }
        : undefined,
      // Replacing all the tools on a stdio reload should send one notice.
      debouncedNotificationMethods: ["notifications/tools/list_changed"],
    }
  );
  return { server, tools: registerTools(server, config, principal) };
}

// HTTP deliberately refuses subscriptions. Suppress only the SDK's expected refusal.
const logMcpError = (scope: string) => (error: Error) => {
  if (error.message.startsWith("subscriptions/listen refused: subscription limit reached")) return;
  console.error(`MCP ${scope} error:`, error);
};

function startStdio(manager: ConnectorManager, stopWatching?: () => void): void {
  const { access } = manager.config;
  if (access) {
    const served = access.summary.needPrincipal.length > 0 ? "every other tool" : "every tool";
    console.error(`Access control: grants restrict HTTP callers only. This stdio server serves ${served} to its client.`);
  }

  // The SDK may probe before choosing the protocol era. Only the last server
  // it builds serves the connection and needs its tools replaced on reload.
  let serving: ReturnType<typeof createServer> | undefined;
  const handle = serveStdio(ctx => {
    const built = createServer(manager.config, ctx);
    serving = built;
    // Legacy clients identify themselves only once, during initialize.
    setStdioClientInfoProvider(() => built.server.server.getClientVersion());
    return built.server;
  }, { onerror: logMcpError("stdio") });

  manager.onPublish = live => {
    if (!serving) return;
    for (const tool of serving.tools) tool.remove();
    serving.tools = registerTools(serving.server, live);
  };
  console.error("MCP server running on stdio");

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.error("Shutting down...");
    stopWatching?.();
    await handle.close();
    await manager.disconnect();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // Parent exit may only be visible as EOF on Windows.
  process.stdin.on("end", shutdown);
}

function startHttp(manager: ConnectorManager, options: HttpOptions, auth: { value: string[]; source: string }): void {
  const { port, host, allowedHosts } = options;
  const app = createHttpApp(manager, allowedHosts, auth.value);
  const authLine = authStartupLine(auth.value.length, auth.source, manager.config.access?.summary.principals);

  // Install the error listener before listen() can report a bind failure.
  const server = http.createServer(app);
  configureHttpKeepAlive(server);
  server.on("error", error => {
    console.error(`Failed to bind HTTP server to ${bracketIPv6(host)}:${port}: ${error.message}`);
    process.exit(1);
  });

  server.listen(port, host, () => {
    // Port 0 asks the OS to choose a port. Report the actual bound address.
    const address = server.address();
    const bound = typeof address === "object" && address ? address : { address: host, port };
    logHttpStartup(bound.address, bound.port, allowedHosts, authLine);
  });
}

function createHttpApp(manager: ConnectorManager, allowedHosts: Set<string>, tokens: string[]) {
  const app = express();
  app.use(express.json({ limit: 100 * 1024 }));

  // Check Host on every request, even when Origin is absent or matches Host.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const result = validateOrigin(origin, req.headers.host, allowedHosts);
    if (!result.ok) {
      return res.status(result.status).json({
        error: result.status === 400 ? "Bad Request" : "Forbidden",
        message: result.message,
      });
    }

    res.header("Access-Control-Allow-Origin", origin || "http://localhost");
    res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name");
    res.header("Access-Control-Allow-Credentials", "true");
    if (req.method === "OPTIONS") return res.sendStatus(200);
    next();
  });

  // Monitors need no token. All subsequent routes check the live access rules.
  app.get("/healthz", (_req, res) => res.status(200).send("OK"));
  app.use(bearerAuth(tokens.map(digestToken), () => manager.config.access));

  // Both protocol eras get a fresh server per request. No server lives long
  // enough to send tool-list changes, so refuse subscriptions immediately
  // instead of holding a stream open until a proxy times out (#474).
  const handler = createMcpHandler(ctx => createServer(manager.config, ctx).server, {
    maxSubscriptions: 0,
    onerror: logMcpError("handler"),
  });
  const handle = toNodeHandler(handler, { onerror: logMcpError("adapter") });
  app.all("/mcp", (req, res) => {
    // express.json() has already consumed the request stream.
    void handle(req, res, req.body);
  });

  // Named principals can use MCP only. The Workbench exposes every source and request.
  app.use(operatorsOnly);
  const frontendPath = path.join(import.meta.dirname, "public");
  app.use(express.static(frontendPath));
  app.get("/api/sources", (_req, res) => listSources(manager.config, res));
  app.get("/api/sources/:sourceId", (req, res) => getSource(manager.config, req.params.sourceId, res));
  app.get("/api/requests", listRequests);
  if (process.env.NODE_ENV !== "development") {
    app.get("*", (_req, res) => res.sendFile(path.join(frontendPath, "index.html")));
  }
  return app;
}

function logHttpStartup(host: string, port: number, allowedHosts: Set<string>, authLine: string): void {
  const displayHost = bracketIPv6(host);
  // Wildcard addresses are valid binds but cannot be used in client URLs.
  const userHost = host === "0.0.0.0" || host === "::" ? "localhost" : displayHost;
  console.error(`HTTP server listening on ${displayHost}:${port}`);
  if (allowedHosts.has(ALLOW_ANY_HOST)) {
    console.error("Allowed hosts: * (DNS-rebinding protection DISABLED — ensure DBHub is fronted by your own auth/proxy)");
  } else {
    console.error(`Allowed hosts: ${[...allowedHosts].join(", ")} (set --allowed-hosts to serve other hostnames)`);
  }
  console.error(authLine);

  if (process.env.NODE_ENV === "development") {
    console.error("Development mode detected!");
    console.error("   Workbench dev server (with HMR): http://localhost:5173");
    console.error(`   Backend API: http://localhost:${port}`);
    console.error("");
  } else {
    console.error(`Workbench at http://${userHost}:${port}/`);
  }
  console.error(`MCP server endpoint at http://${userHost}:${port}/mcp`);
}
