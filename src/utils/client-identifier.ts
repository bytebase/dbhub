/**
 * Client Identifier Utility
 * Extracts client information from MCP request context
 */

import { CLIENT_INFO_META_KEY } from "@modelcontextprotocol/server";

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
  const fromEnvelope = ctx?.mcpReq?.envelope?.[CLIENT_INFO_META_KEY]?.name;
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

/**
 * The named principal a call is made by, or undefined for every other caller:
 * an operator token, an HTTP server with authentication off, and stdio. The
 * HTTP middleware verified the principal's token and put its ID here; the
 * client cannot set it. Tool definitions are shared by every request, so this
 * is the only place a handler can learn its caller.
 */
export function getPrincipalId(ctx: any): string | undefined {
  const id = ctx?.http?.authInfo?.clientId;
  return typeof id === "string" && id !== "" ? id : undefined;
}
