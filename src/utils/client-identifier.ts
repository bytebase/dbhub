/**
 * Client Identifier Utility
 * Extracts client information from MCP request context
 */

/**
 * Extract client identifier from request context
 * Returns User-Agent for HTTP transport, "stdio" for STDIO transport
 *
 * @param ctx - The context passed by MCP SDK to tool handlers
 * @returns Client identifier string (User-Agent or "stdio")
 */
export function getClientIdentifier(ctx: any): string {
  // MCP SDK v2 exposes the HTTP request as a Web Standard Request at ctx.http.req
  // (undefined on stdio transport)
  const userAgent = ctx?.http?.req?.headers.get("user-agent");
  if (userAgent) {
    return userAgent;
  }

  // Default for STDIO mode
  return "stdio";
}

/** `_meta` envelope key carrying the client's name and version (protocol revision 2026-07-28). */
const CLIENT_INFO_ENVELOPE_KEY = "io.modelcontextprotocol/clientInfo";

type ClientInfoProvider = () => { name?: string } | undefined;

// stdio serves exactly one client per process, so its `initialize` client info
// can be held here. HTTP builds a server per request and must not use it: a
// concurrent request would read another client's name.
let stdioClientInfoProvider: ClientInfoProvider | undefined;

export function setStdioClientInfoProvider(provider: ClientInfoProvider | undefined): void {
  stdioClientInfoProvider = provider;
}

/**
 * Short client name for statement attribution (see sql-comment.ts), or
 * undefined when the client did not say who it is. Self-reported by the client.
 */
export function getClientName(ctx: any): string | undefined {
  const fromEnvelope = ctx?.mcpReq?.envelope?.[CLIENT_INFO_ENVELOPE_KEY]?.name;
  if (typeof fromEnvelope === "string" && fromEnvelope !== "") {
    return fromEnvelope;
  }
  if (!ctx?.http) {
    const name = stdioClientInfoProvider?.()?.name;
    return typeof name === "string" && name !== "" ? name : undefined;
  }
  const userAgent: string | null | undefined = ctx.http.req?.headers.get("user-agent");
  const token = userAgent?.trim().split(/[\s/]/)[0];
  return token ? token : undefined;
}
