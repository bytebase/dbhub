import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { z } from "zod";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { bearerAuth, operatorsOnly } from "../auth-token.js";
import { getPrincipalId } from "../client-identifier.js";
import { NO_PRINCIPALS, digestToken, type AccessState } from "../../access/grants.js";

/**
 * The auth middleware in front of the MCP SDK, as server.ts mounts it: what
 * of a request reaches the server factory and a tool handler. The SDK copies
 * the request's headers to handlers on its own, so this is checked against
 * the SDK itself, in both protocol eras, and not against a stub.
 */

const OPERATOR = "operator-token";
const ALICE = "alice-token";

const access: AccessState = {
  ...NO_PRINCIPALS,
  tokens: [{ digest: digestToken(ALICE), principal: "alice" }],
};

type Era = "2025-11-25" | "2026-07-28";

/** What the probe tool reports of the request that called it. */
interface Seen {
  /** `ctx.authInfo` as the server factory was given it */
  factoryAuthInfo: unknown;
  /** `ctx.http.authInfo` as the handler was given it */
  handlerAuthInfo: unknown;
  /** The principal a DBHub handler would read */
  principal: string | null;
  /** Every header of the request the handler can read */
  headers: Record<string, string>;
}

describe("bearerAuth in front of the MCP SDK", () => {
  let server: Server;
  let baseUrl: string;
  let liveAccess: AccessState | undefined = access;
  let operatorTokens = [OPERATOR];

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    // Rebuilt per request, so a test can change who is accepted.
    app.use((req, res, next) => bearerAuth(operatorTokens.map(digestToken), () => liveAccess)(req, res, next));

    const mcpHandler = createMcpHandler((factoryCtx) => {
      const mcp = new McpServer({ name: "probe", version: "1.0.0" });
      mcp.registerTool(
        "whoami",
        { description: "Reports what the handler can see of its request", inputSchema: z.object({}) },
        async (_args, ctx: any) => {
          const seen: Seen = {
            factoryAuthInfo: factoryCtx.authInfo ?? null,
            handlerAuthInfo: ctx.http?.authInfo ?? null,
            principal: getPrincipalId(ctx) ?? null,
            headers: Object.fromEntries(ctx.http.req.headers.entries()),
          };
          return { content: [{ type: "text" as const, text: JSON.stringify(seen) }] };
        }
      );
      return mcp;
    });
    const mcpNodeHandler = toNodeHandler(mcpHandler);
    app.all("/mcp", (req, res) => {
      void mcpNodeHandler(req, res, req.body);
    });

    app.use(operatorsOnly);
    app.get("/api/echo", (req, res) => {
      res.json({ authorization: req.headers.authorization ?? null });
    });

    server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, () => resolve(listening));
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Server did not report a bound port");
    }
    baseUrl = `http://localhost:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });

  /** Call the probe tool as a client of the given era, and return the HTTP status and what it saw. */
  async function whoami(era: Era, authorization?: string): Promise<{ status: number; seen?: Seen; body: any }> {
    const modern = era === "2026-07-28";
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Request-Tag": "kept",
        ...(authorization === undefined ? {} : { Authorization: authorization }),
        ...(modern ? { "Mcp-Protocol-Version": era, "Mcp-Method": "tools/call", "Mcp-Name": "whoami" } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "call-1",
        method: "tools/call",
        params: {
          name: "whoami",
          arguments: {},
          ...(modern
            ? {
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": era,
                  "io.modelcontextprotocol/clientCapabilities": {},
                  "io.modelcontextprotocol/clientInfo": { name: "auth-middleware-test", version: "1.0.0" },
                },
              }
            : {}),
        },
      }),
    });
    let text = await response.text();
    if (response.headers.get("content-type")?.includes("text/event-stream")) {
      text = text.split("\n").find((line) => line.startsWith("data: "))?.slice("data: ".length) ?? text;
    }
    const body = JSON.parse(text);
    const content = body.result?.content?.[0]?.text;
    return { status: response.status, body, seen: content === undefined ? undefined : JSON.parse(content) };
  }

  describe.each<Era>(["2025-11-25", "2026-07-28"])("with a %s client", (era) => {
    it("hands a principal's identity to the factory and the handler, and its token to neither", async () => {
      const { status, seen, body } = await whoami(era, `Bearer ${ALICE}`);

      expect(status, JSON.stringify(body)).toBe(200);
      const identity = { token: "", clientId: "alice", scopes: [] };
      expect(seen!.factoryAuthInfo).toEqual(identity);
      expect(seen!.handlerAuthInfo).toEqual(identity);
      expect(seen!.principal).toBe("alice");
      expect(seen!.headers).not.toHaveProperty("authorization");
      // Nothing the handler was given holds the token, under any name.
      expect(JSON.stringify(seen)).not.toContain(ALICE);
      // The other headers are still the request's.
      expect(seen!.headers["x-request-tag"]).toBe("kept");
    });

    it("hands an operator no identity, and keeps its token from the handler too", async () => {
      const { status, seen, body } = await whoami(era, `bearer ${OPERATOR}`);

      expect(status, JSON.stringify(body)).toBe(200);
      expect(seen).toMatchObject({ factoryAuthInfo: null, handlerAuthInfo: null, principal: null });
      expect(seen!.headers).not.toHaveProperty("authorization");
      expect(JSON.stringify(seen)).not.toContain(OPERATOR);
    });

    it.each([
      ["no token", undefined, "Missing or malformed Authorization header. Expected: Bearer <token>"],
      ["an unknown token", "Bearer carol-token", "Invalid bearer token"],
    ])("answers %s with 401 before the SDK is reached", async (_name, authorization, message) => {
      const { status, seen, body } = await whoami(era, authorization);

      expect(status).toBe(401);
      expect(body).toEqual({ error: "Unauthorized", message });
      expect(seen).toBeUndefined();
    });
  });

  it("removes whatever Authorization header a request carries when authentication is off", async () => {
    [liveAccess, operatorTokens] = [undefined, []];
    try {
      const { status, seen } = await whoami("2026-07-28", "Bearer a-proxy-credential");

      expect(status).toBe(200);
      expect(seen).toMatchObject({ factoryAuthInfo: null, principal: null });
      expect(JSON.stringify(seen)).not.toContain("a-proxy-credential");
    } finally {
      [liveAccess, operatorTokens] = [access, [OPERATOR]];
    }
  });

  describe("operatorsOnly, on the routes after the MCP endpoint", () => {
    const echo = (authorization: string) => fetch(`${baseUrl}/api/echo`, { headers: { Authorization: authorization } });

    it("answers a principal with 403", async () => {
      const response = await echo(`Bearer ${ALICE}`);

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        error: "Forbidden",
        message: "This token is for the MCP endpoint (/mcp) only.",
      });
    });

    it("lets an operator through, without its token", async () => {
      const response = await echo(`Bearer ${OPERATOR}`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ authorization: null });
    });
  });
});
