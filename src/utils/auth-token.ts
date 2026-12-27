import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { digestToken, type AccessState } from "../access/grants.js";

/**
 * Who an HTTP request is from, by its `Authorization` header.
 *
 * - `open`: authentication is off, and every request is served.
 * - `operator`: a token from `--auth-token` / `DBHUB_AUTH_TOKEN`. Full access.
 * - `principal`: the token of a `[[principals]]` entry. Its grants decide
 *   which tools it has, and it has no access outside the MCP endpoint.
 * - `refused`: authentication is on and the request has no accepted token.
 */
export type Caller =
  | { kind: "open" }
  | { kind: "operator" }
  | { kind: "principal"; id: string }
  | { kind: "refused"; status: 401; message: string };

const BEARER_PREFIX = "Bearer ";

/**
 * Bearer token auth for the HTTP transport (issue #66): "anyone with the
 * server URL can access the database." Authentication is on when an operator
 * token is configured or the live configuration has access rules; configuring
 * either is itself the opt-in (see `resolveAuthTokens()` in
 * `src/config/env.ts`), so there is no separate "--require-auth" flag to
 * forget to set. With it on and no credential left to present, as after a
 * reload that removed the last principal, every request is refused.
 *
 * The presented token is hashed and its digest compared with the digest of
 * every operator and principal token, each in constant time and with no early
 * exit, so the time taken says nothing about which token came close or whose
 * it was. `operatorDigests` are `digestToken` of the operator tokens.
 *
 * This intentionally stops at shared secrets rather than implementing the MCP
 * spec's full OAuth 2.1 resource-server model (RFC 9728 protected-resource
 * metadata, authorization-server discovery, dynamic client registration,
 * PKCE). That machinery solves multi-tenant identity federation; a principal
 * here is a name the operator gave a token.
 */
export function resolveCaller(
  authorizationHeader: string | undefined,
  operatorDigests: readonly Buffer[],
  access: AccessState | undefined
): Caller {
  if (operatorDigests.length === 0 && access === undefined) {
    return { kind: "open" };
  }

  // The auth scheme is case-insensitive (RFC 9110 section 11.1); the token is not.
  if (
    !authorizationHeader ||
    authorizationHeader.slice(0, BEARER_PREFIX.length).toLowerCase() !== BEARER_PREFIX.toLowerCase()
  ) {
    return {
      kind: "refused",
      status: 401,
      message: "Missing or malformed Authorization header. Expected: Bearer <token>",
    };
  }

  const presented = digestToken(authorizationHeader.slice(BEARER_PREFIX.length));
  let isOperator = false;
  for (const digest of operatorDigests) {
    if (timingSafeEqual(presented, digest)) {
      isOperator = true;
    }
  }
  let principal: string | undefined;
  for (const token of access?.tokens ?? []) {
    if (timingSafeEqual(presented, token.digest)) {
      principal = token.principal;
    }
  }

  if (isOperator) {
    return { kind: "operator" };
  }
  if (principal !== undefined) {
    return { kind: "principal", id: principal };
  }
  return { kind: "refused", status: 401, message: "Invalid bearer token" };
}

/** An HTTP request the auth middleware has found to be from a named principal. */
type PrincipalRequest = Request & { auth?: AuthInfo };

/**
 * The Express middleware in front of every protected route. It answers `401`
 * to a request `resolveCaller` refuses, and otherwise passes the request on
 * with the caller's identity and without its credential:
 *
 * - `req.auth` is set for a named principal, and for nobody else. The SDK
 *   hands it to the server factory as `ctx.authInfo` and to tool handlers as
 *   `ctx.http.authInfo`. Its type requires a token, which is left empty.
 * - The `Authorization` header is removed. The SDK copies the request's
 *   headers to tool handlers (`ctx.http.req.headers`) whatever `req.auth`
 *   says, so the bearer token would otherwise reach every handler. Nothing
 *   past this point needs it: the identity is all that is passed on.
 *
 * `liveAccess` is read on every request, so a token that a reload rotated or
 * removed stops working with that reload.
 */
export function bearerAuth(
  operatorDigests: readonly Buffer[],
  liveAccess: () => AccessState | undefined
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const caller = resolveCaller(req.headers.authorization, operatorDigests, liveAccess());
    if (caller.kind === "refused") {
      res.header("WWW-Authenticate", "Bearer");
      res.status(caller.status).json({ error: "Unauthorized", message: caller.message });
      return;
    }
    delete req.headers.authorization;
    if (caller.kind === "principal") {
      const auth: AuthInfo = { token: "", clientId: caller.id, scopes: [] };
      (req as PrincipalRequest).auth = auth;
    }
    next();
  };
}

/**
 * Answers `403` to a named principal. Mounted after the MCP endpoint and
 * ahead of everything else: the Workbench and its API show every source's
 * settings and every caller's requests.
 */
export const operatorsOnly: RequestHandler = (req, res, next) => {
  if ((req as PrincipalRequest).auth) {
    res.status(403).json({ error: "Forbidden", message: "This token is for the MCP endpoint (/mcp) only." });
    return;
  }
  next();
};

/**
 * The startup line that says whether HTTP asks for a bearer token, and whose.
 * `principals` is undefined when the configuration has no access rules.
 */
export function authStartupLine(operatorTokens: number, operatorTokenSource: string, principals?: number): string {
  if (principals === undefined) {
    return operatorTokens > 0
      ? `Auth: bearer token required (${operatorTokens} token(s) configured via ${operatorTokenSource})`
      : 'Auth: disabled (set --auth-token or DBHUB_AUTH_TOKEN to require a bearer token)';
  }
  const operators =
    operatorTokens > 0
      ? `${operatorTokens} operator token${operatorTokens === 1 ? "" : "s"} via ${operatorTokenSource}`
      : "no operator token";
  return `Auth: bearer token required (${operators}, ${principals} principal${principals === 1 ? "" : "s"})`;
}
