import { afterEach, describe, expect, it } from "vitest";
import { getClientName, getPrincipalId, setStdioClientInfoProvider } from "../client-identifier.js";

const httpCtx = (userAgent?: string, envelope?: Record<string, unknown>) => ({
  mcpReq: { envelope },
  http: { req: { headers: new Headers(userAgent ? { "user-agent": userAgent } : {}) } },
});

describe("getClientName", () => {
  afterEach(() => setStdioClientInfoProvider(undefined));

  it("prefers clientInfo from the request envelope", () => {
    const ctx = httpCtx("node", { "io.modelcontextprotocol/clientInfo": { name: "cursor", version: "1" } });
    expect(getClientName(ctx)).toBe("cursor");
  });

  it("uses the first User-Agent product token, without its version", () => {
    expect(getClientName(httpCtx("claude-code/2.1.0 (darwin; arm64)"))).toBe("claude-code");
    expect(getClientName(httpCtx("Mozilla/5.0 (X11)"))).toBe("Mozilla");
  });

  it("is undefined on HTTP without a User-Agent", () => {
    expect(getClientName(httpCtx())).toBeUndefined();
  });

  it("uses the initialize-time client info on stdio", () => {
    setStdioClientInfoProvider(() => ({ name: "claude-desktop", version: "1.0" }));
    expect(getClientName({ mcpReq: {} })).toBe("claude-desktop");
  });

  it("never uses the stdio provider for an HTTP request", () => {
    setStdioClientInfoProvider(() => ({ name: "claude-desktop", version: "1.0" }));
    expect(getClientName(httpCtx())).toBeUndefined();
  });

  it("is undefined on stdio when nothing is known", () => {
    expect(getClientName({})).toBeUndefined();
    expect(getClientName(undefined)).toBeUndefined();
  });
});

describe("getPrincipalId", () => {
  it("is the ID the HTTP middleware verified", () => {
    const ctx = { http: { authInfo: { token: "", clientId: "alice", scopes: [] } } };
    expect(getPrincipalId(ctx)).toBe("alice");
  });

  it.each([
    ["an operator or open HTTP caller, which has no authInfo", httpCtx("claude-code/2.1.0")],
    ["stdio, which has no HTTP request", { mcpReq: {} }],
    ["an authInfo with no client ID", { http: { authInfo: { token: "", scopes: [] } } }],
    ["an empty client ID", { http: { authInfo: { token: "", clientId: "", scopes: [] } } }],
    ["a client ID that is not a string", { http: { authInfo: { clientId: 7 } } }],
    ["no context", undefined],
  ])("is undefined for %s", (_name, ctx) => {
    expect(getPrincipalId(ctx)).toBeUndefined();
  });

  it("does not take a principal from what the client sends", () => {
    const ctx = httpCtx("alice", { "io.modelcontextprotocol/clientInfo": { name: "alice" } });
    expect(getPrincipalId(ctx)).toBeUndefined();
  });
});
