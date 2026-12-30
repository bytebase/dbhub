import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { SSH_FINGERPRINTS } from "../../__fixtures__/ssh-keys.js";
import { ConnectorManager } from "../manager.js";
import type { Connector, ConnectorConfig } from "../interface.js";
import * as sourceDsn from "../../config/source-dsn.js";
import * as loader from "../../utils/module-loader.js";
import { CONNECTOR_TYPES, connectorTypeForDSN, isSqlConnectorType } from "../databases.js";
import type { SourceConfig, ToolConfig } from "../../types/config.js";
import { MAX_CONNECTION_TIMEOUT_SECONDS } from "../../utils/connect-timeout.js";
import { TUNNEL_ERROR_MARKER } from "../../utils/error-classifier.js";
import { SSHTunnel } from "../../utils/ssh-tunnel.js";

const mocks = vi.hoisted(() => ({
  generateRdsAuthToken: vi.fn(),
  parseSSHConfig: vi.fn(),
  resolveJumpHosts: vi.fn(),
}));

vi.mock("../../utils/aws-rds-signer.js", () => ({ generateRdsAuthToken: mocks.generateRdsAuthToken }));
vi.mock(import("../../utils/ssh-config-parser.js"), async (original) => ({
  ...await original(),
  parseSSHConfig: mocks.parseSSHConfig,
  resolveJumpHosts: mocks.resolveJumpHosts,
}));

const srcA: SourceConfig = { id: "a", type: "postgres", dsn: "postgres://u:p@h/a" };
const srcB: SourceConfig = { id: "b", type: "postgres", dsn: "postgres://u:p@h/b" };
const BASTION = { ssh_host: "bastion.example.com", ssh_user: "ubuntu", ssh_password: "secret" };
const AWS_IAM_TOKEN_REFRESH_MS = 14 * 60 * 1000;
const iam: SourceConfig = {
  id: "mysql_iam", type: "mysql", aws_iam_auth: true, aws_region: "eu-west-1",
  dsn: "mysql://dbuser:ignored@mydb.abc123.eu-west-1.rds.amazonaws.com:3306/mydb",
};

type Connect = (dsn: string, initScript: string | undefined, config: ConnectorConfig) => Promise<void>;
const connect = vi.fn<Connect>();
const never = () => new Promise<void>(() => {});

// Each attempt gets a fresh pool. Tests can script the next login and inspect
// the lifetime of each pool independently, even across a reload or refresh.
function stubConnector(id: SourceConfig["type"], sourceId: string) {
  return { id, sourceId, connect: vi.fn(connect), disconnect: vi.fn<Connector["disconnect"]>().mockResolvedValue(undefined) };
}

let manager: ConnectorManager;
let instances: ReturnType<typeof stubConnector>[];
let errorSpy: MockInstance;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("SSH_AUTH_SOCK", "");
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.generateRdsAuthToken.mockReset().mockResolvedValue("token");
  mocks.parseSSHConfig.mockReset();
  mocks.resolveJumpHosts.mockReset();
  connect.mockReset().mockResolvedValue(undefined);
  manager = new ConnectorManager();
  instances = [];
  vi.spyOn(loader, "createConnector").mockImplementation(async (dsn, sourceId) => {
    const id = connectorTypeForDSN(dsn);
    if (!id) return null;
    const pool = stubConnector(id, sourceId);
    instances.push(pool);
    return pool as unknown as Connector;
  });
});

afterEach(async () => {
  await manager.disconnect();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function start(...sources: SourceConfig[]) {
  return manager.start({ sources });
}

function stubSSHTunnel() {
  return {
    establish: vi.spyOn(SSHTunnel.prototype, "establish").mockResolvedValue({
      localPort: 55555, targetHost: "db.internal", targetPort: 5432,
    }),
    close: vi.spyOn(SSHTunnel.prototype, "close").mockResolvedValue(undefined),
  };
}

describe("ConnectorManager SSH tunnels", () => {
  const source: SourceConfig = { ...srcA, dsn: "postgres://user:pass@db.internal/mydb", ssh_host: "mybastion" };

  it.each([
    ["postgres", 5432],
    ["mysql", 3306],
    ["mariadb", 3306],
    ["sqlserver", 1433],
    ["oracle", 1521],
    ["clickhouse", 8123],
    ["clickhouse", 8443, "?sslmode=require"],
  ] as const)("targets the %s port %i when the DSN omits it", async (type, targetPort, query: string = "") => {
    const { establish } = stubSSHTunnel();
    await start({ ...source, ...BASTION, type, dsn: `${type}://user:pass@db.internal/mydb${query}` });
    expect(establish.mock.calls[0][1]).toEqual({ targetHost: "db.internal", targetPort });
  });

  it.each([
    ["duckdb", "duckdb:///:memory:"],
    ["mongodb", "mongodb+srv://cluster.example.com/db"],
    ["redis", "rediss://cache.example.com"],
  ] as const)("rejects SSH for %s before opening a tunnel", async (type, dsn) => {
    const { establish } = stubSSHTunnel();
    await expect(start({ ...source, ...BASTION, type, dsn })).rejects.toThrow("SSH tunnels are not supported");
    expect(establish).not.toHaveBeenCalled();
  });

  it.each([
    [{}, { username: "ubuntu", port: 2222, privateKey: "/home/user/.ssh/id_rsa", privateKeyDiscovered: true }],
    [
      { ssh_user: "override-user", ssh_port: 3333, ssh_key: "/custom/key" },
      { username: "override-user", port: 3333, privateKey: "/custom/key", privateKeyDiscovered: undefined },
    ],
  ])("merges the SSH alias with explicit settings %j", async (overrides, expected) => {
    const { establish } = stubSSHTunnel();
    mocks.parseSSHConfig.mockReturnValue({
      host: "bastion.example.com", username: "ubuntu", port: 2222,
      privateKey: "/home/user/.ssh/id_rsa", privateKeyDiscovered: true,
    });
    await start({ ...source, ...overrides });
    expect(mocks.parseSSHConfig).toHaveBeenCalledWith("mybastion", expect.stringContaining(".ssh/config"));
    expect(establish.mock.calls[0][0]).toMatchObject({ host: "bastion.example.com", ...expected });
  });

  it("requires a user and credentials, accepting an ambient agent", async () => {
    const { establish } = stubSSHTunnel();
    await expect(start(source)).rejects.toThrow("SSH tunnel requires ssh_user");
    mocks.parseSSHConfig.mockReturnValue({ host: "bastion.example.com", username: "ubuntu" });
    await expect(start(source)).rejects.toThrow("SSH tunnel requires either ssh_password or ssh_key");
    expect(establish).not.toHaveBeenCalled();

    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/agent.sock");
    await start(source);
    expect(establish).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ ssh_agent: "/tmp/configured.sock" }, { agent: "/tmp/configured.sock", port: 22 }],
    [
      { ssh_key: "/custom/key", ssh_port: 2222, ssh_passphrase: "unlock" },
      { privateKey: "/custom/key", port: 2222, passphrase: "unlock", privateKeyDiscovered: undefined },
    ],
    [
      { ssh_key: "/alias/key", ssh_key_discovered: true, ssh_password: "fallback" },
      { privateKey: "/alias/key", privateKeyDiscovered: true, password: "fallback" },
    ],
    [{ ssh_password: "secret" }, { password: "secret", port: 22 }],
  ])("connects through a direct bastion using %j", async (ssh, expected) => {
    const { establish } = stubSSHTunnel();
    await start({
      ...source, ...ssh, ssh_host: "bastion.example.com", ssh_user: "ubuntu",
      dsn: "postgres://user:pass@db.internal:6543/mydb",
    });
    expect(mocks.parseSSHConfig).not.toHaveBeenCalled();
    expect(establish).toHaveBeenCalledWith(
      expect.objectContaining({ host: "bastion.example.com", username: "ubuntu", hostKeyFingerprints: undefined, ...expected }),
      { targetHost: "db.internal", targetPort: 6543 }
    );
  });

  it("passes parsed host fingerprints and resolved jump hosts to the tunnel", async () => {
    const { establish } = stubSSHTunnel();
    const hops = [{ host: "jump.example.com", port: 22 }];
    mocks.resolveJumpHosts.mockReturnValue(hops);
    await start({ ...source, ...BASTION, ssh_proxy_jump: "jump", ssh_host_key_fingerprint: SSH_FINGERPRINTS.join("=, ") });
    expect(mocks.resolveJumpHosts).toHaveBeenCalledWith("jump", expect.stringContaining(".ssh/config"));
    expect(establish.mock.calls[0][0]).toMatchObject({ hostKeyFingerprints: SSH_FINGERPRINTS, resolvedJumpHosts: hops });
  });

  it.each(["jump host", "tunnel"])("tags %s failures as tunnel errors", async (stage) => {
    const { establish } = stubSSHTunnel();
    const error = new Error("SSH failed");
    if (stage === "jump host") mocks.resolveJumpHosts.mockImplementation(() => { throw error; });
    else establish.mockRejectedValue(error);
    await expect(start({ ...source, ...BASTION, ssh_proxy_jump: "jump" })).rejects.toBe(error);
    expect(error).toHaveProperty(TUNNEL_ERROR_MARKER, true);
  });

  it.each(["No connector found", "password authentication failed"])("closes every failed tunnel on retry (%s)", async (message) => {
    const { establish, close } = stubSSHTunnel();
    if (message === "No connector found") vi.mocked(loader.createConnector).mockResolvedValue(null);
    else connect.mockRejectedValue(new Error(message));
    await start({ ...source, ...BASTION, lazy: true });
    for (const attempt of [1, 2]) {
      await expect(manager.ensureConnected()).rejects.toThrow(message);
      expect(establish).toHaveBeenCalledTimes(attempt);
      expect(close).toHaveBeenCalledTimes(attempt);
      expect(manager.config.sources.get("a")?.connection).toBeUndefined();
    }
  });

  it("rewrites only the endpoint of a DSN with raw password characters", async () => {
    const { establish } = stubSSHTunnel();
    await start({ ...source, ...BASTION, dsn: "postgres://user:pa#ss@db.internal/mydb?sslmode=require" });
    expect(establish.mock.calls[0][1]).toEqual({ targetHost: "db.internal", targetPort: 5432 });
    expect(connect.mock.calls[0][0]).toBe("postgres://user:pa#ss@127.0.0.1:55555/mydb?sslmode=require");
  });
});

describe("ConnectorManager IAM authentication", () => {
  it("signs the decoded username and IPv6 host and keeps the token out of the DSN", async () => {
    const token = "token with spaces/+?=";
    mocks.generateRdsAuthToken.mockResolvedValue(token);
    await start({
      ...iam, aws_profile: "ngqa",
      dsn: "mysql://dbuser%40example.com:ignored@[2001:db8::10]:3307/mydb?connectTimeout=5000&sslmode=disable",
    });
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledWith({
      hostname: "2001:db8::10", port: 3307, username: "dbuser@example.com", region: "eu-west-1", profile: "ngqa",
    });
    const [dsn, , config] = connect.mock.calls[0];
    expect(dsn).toBe("mysql://dbuser%40example.com:@[2001:db8::10]:3307/mydb?sslmode=require&connectTimeout=5000");
    expect(config.iamToken).toBe(token);
    expect(errorSpy.mock.calls.flat().join(" ")).not.toContain(token);
  });

  it("rejects an invalid TLS mode before requesting an IAM token", async () => {
    await expect(start({ ...iam, dsn: `${iam.dsn}?sslmode=invalid&sslmode=require` })).rejects.toThrow("Unsupported sslmode");
    expect(mocks.generateRdsAuthToken).not.toHaveBeenCalled();
  });

  it.each([
    ["mysql", "disable&%73slmode=verify-full", "verify-full"],
    ["mariadb", "verify-ca", "verify-ca"],
  ] as const)("rotates %s pools while keeping TLS and session options", async (type, mode, expected) => {
    mocks.generateRdsAuthToken.mockResolvedValueOnce("first-token").mockResolvedValueOnce("next-token");
    const options = { timezone: "Z", charset: "utf8mb4", collation: "utf8mb4_bin" };
    await start({ ...iam, ...options, type, dsn: `${type}://dbuser:ignored@db/mydb?sslmode=${mode}` });
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS - 1);
    expect(connect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(connect.mock.calls.map(([, , config]) => config.iamToken)).toEqual(["first-token", "next-token"]);
    for (const [dsn, , config] of connect.mock.calls) {
      expect(dsn).toBe(`${type}://dbuser:@db:3306/mydb?sslmode=${expected}`);
      expect(config).toMatchObject(options);
    }
    expect(instances[0].disconnect).toHaveBeenCalledOnce();
    expect(errorSpy.mock.calls.flat().join(" ")).not.toMatch(/first-token|next-token/);
    await manager.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops rotation on failure, retries on demand and resumes after reauthentication", async () => {
    await start(iam);
    expect(manager.getConnector()).toBe(instances[0]);
    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls.filter(([line]) => /failed to connect|token refresh/.test(line))).toEqual([
      ["Source 'mysql_iam' failed to connect: SSO session expired"],
      ["AWS IAM token refresh: source 'mysql_iam' has no connection now, and reconnects on its next call."],
    ]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS * 3);
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(2);
    expect(manager.getSourceIds()).toEqual([iam.id]);

    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await expect(manager.ensureConnected(iam.id)).rejects.toThrow("SSO session expired");
    mocks.generateRdsAuthToken.mockResolvedValueOnce("token-2");
    await manager.ensureConnected(iam.id);
    expect(manager.getConnector()).toBe(instances[1]);
    expect(connect.mock.calls[1][2].iamToken).toBe("token-2");

    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getConnector()).toBe(instances[2]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it.each(["timed out", "Connection lost"])("continues rotation when closing the previous pool fails (%s)", async (message) => {
    await start(iam);
    if (message === "timed out") instances[0].disconnect.mockImplementation(never);
    else instances[0].disconnect.mockRejectedValue(new Error(message));

    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(manager.getConnector()).toBe(instances[1]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(errorSpy).toHaveBeenCalledWith(
      "Error closing the replaced connection for source 'mysql_iam':",
      expect.objectContaining({ message: expect.stringContaining(message) })
    );

    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getConnector()).toBe(instances[2]);
  });

  it("allows an immediate retry after a failed refresh even if the old pool hangs", async () => {
    await start(iam);
    instances[0].disconnect.mockImplementation(never);
    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    await manager.ensureConnected();
    expect(manager.getConnector()).toBe(instances[1]);
  });

  it("opens a new tunnel before retiring the old one and closes both on a failed rotation", async () => {
    const { establish, close } = stubSSHTunnel();
    establish.mockResolvedValueOnce({ localPort: 55001, targetHost: "mydb", targetPort: 3306 });
    await start({ ...iam, ...BASTION });
    instances[0].disconnect.mockRejectedValue(new Error("Connection lost"));

    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(connect.mock.calls[1][0]).toContain("127.0.0.1:55555");
    expect(establish.mock.invocationCallOrder[1]).toBeLessThan(close.mock.invocationCallOrder[0]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close.mock.contexts[0]).toBe(establish.mock.contexts[0]);
    expect(manager.config.sources.get(iam.id)?.connection?.tunnel).toBe(establish.mock.contexts[1]);

    connect.mockRejectedValueOnce(new Error("access denied"));
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(close).toHaveBeenCalledTimes(3);
    expect(close.mock.contexts[1]).toBe(establish.mock.contexts[2]);
    expect(close.mock.contexts[2]).toBe(establish.mock.contexts[1]);
    expect(manager.config.sources.get(iam.id)?.connection).toBeUndefined();
  });

  it.each(["removed", "replaced"])("discards an in-flight refresh if its source is %s", async (action) => {
    await start(iam);
    let finish!: () => void;
    connect.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances[1].connect).toHaveBeenCalledTimes(1);
    expect(manager.getConnector()).toBe(instances[0]);

    const next = action === "removed"
      ? { ...srcB, lazy: true }
      : { ...iam, dsn: "mysql://dbuser:ignored@other.abc123.eu-west-1.rds.amazonaws.com:3306/mydb" };
    manager.reload({ sources: [next] });
    expect(manager.getSourceIds()).toEqual([next.id]);
    expect(() => manager.getConnector(iam.id)).toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(instances).toHaveLength(2);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);

    if (action === "replaced") {
      expect(manager.getConnector()).toBe(instances[2]);
      expect(manager.getSourceConfig(iam.id)).toBe(next);
      expect(connect.mock.calls[2][0]).toContain("other.abc123");
      await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
      expect(connect.mock.calls[3][0]).toContain("other.abc123");
      expect(instances).toHaveLength(4);
    } else {
      await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
      expect(instances).toHaveLength(2);
    }
  });
});

describe("PostgreSQL IAM authentication on demand", () => {
  const source: SourceConfig = {
    id: "production", type: "postgres", host: "db.example.com", port: 5432,
    database: "db", user: "db_user", aws_iam_auth: true,
    aws_region: "us-east-1", aws_profile: "production", lazy: true,
  };
  beforeEach(() => {
    connect.mockImplementation(async (_dsn, _init, options) => { await options.password?.(); });
  });

  it("authenticates new connections, never refreshes an idle source on a timer", async () => {
    await start(source);
    expect(mocks.generateRdsAuthToken).not.toHaveBeenCalled();
    await manager.ensureConnected(source.id);
    const [dsn, , config] = connect.mock.calls[0];
    expect(config.password).toBeTypeOf("function");
    expect(dsn).not.toContain("token");
    expect(dsn).toContain("sslmode=require");
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(1);

    // A pool opening several sockets shares only the in-flight token request.
    const password = config.password!;
    await Promise.all(Array.from({ length: 8 }, () => password()));
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(2);
    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await expect(password()).rejects.toThrow("SSO session expired");
    await expect(password()).resolves.toBe("token");
    expect(manager.getConnector(source.id)).toBeDefined();
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(4);
  });

  it("closes the SSH tunnel after IAM fails and signs the original endpoint on retry", async () => {
    const { close } = stubSSHTunnel();
    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await start({ ...source, ...BASTION, sslmode: "verify-full" });
    await expect(manager.ensureConnected(source.id)).rejects.toThrow("SSO session expired");
    expect(close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledOnce();

    await Promise.all(Array.from({ length: 8 }, () => manager.ensureConnected(source.id)));
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls[1][0]).toContain("127.0.0.1:55555");
    expect(connect.mock.calls[1][0]).toContain("sslmode=verify-full");
    expect(mocks.generateRdsAuthToken).toHaveBeenLastCalledWith({
      hostname: "db.example.com", port: 5432, username: "db_user",
      region: "us-east-1", profile: "production",
    });
    expect(manager.getConnector(source.id)).toBeDefined();
  });

  it.each([false, true])("shares a pending login only within one profile (changed: %s)", async changed => {
    let finishLogin!: (token: string) => void;
    mocks.generateRdsAuthToken.mockReturnValueOnce(new Promise<string>(resolve => { finishLogin = resolve; }));
    connect.mockImplementationOnce(async (_dsn, _init, options: ConnectorConfig) => {
      void options.password!().catch(() => {});
      throw new Error("Connection timeout");
    });
    await start(source);
    await expect(manager.ensureConnected(source.id)).rejects.toThrow("Connection timeout");
    const profile = changed ? "replacement" : source.aws_profile;
    manager.reload({ sources: [{ ...source, aws_profile: profile }] });
    const retry = manager.ensureConnected(source.id);
    await vi.advanceTimersByTimeAsync(0);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(changed ? 2 : 1);
    expect(mocks.generateRdsAuthToken).toHaveBeenLastCalledWith(expect.objectContaining({ profile }));
    finishLogin("token");
    await retry;
    expect(manager.getConnector(source.id)).toBeDefined();
  });
});

describe("ConnectorManager source lifecycle", () => {
  it.each([true, false])("keeps the startup Oracle Thick setting (%s) for a lazy source added on reload", async thick => {
    manager = new ConnectorManager(thick);
    await start(srcA);
    manager.reload({ sources: [srcA, { id: "ora", type: "oracle", dsn: "oracle://u:p@db/app", lazy: true }] });
    await manager.ensureConnected("ora");
    expect(connect.mock.calls[1][2].oracleThick).toBe(thick);
  });

  it("passes source options to the driver", async () => {
    const session = { lock_timeout: "5s" };
    await start({
      ...srcA, connection_timeout: 3, query_timeout: 7, pool_max_connections: 5, search_path: "app", session,
    });
    expect(connect.mock.calls[0][2]).toMatchObject({
      connectionTimeoutSeconds: 3, queryTimeoutSeconds: 7, poolMaxConnections: 5, searchPath: "app", sessionSettings: session,
    });
  });

  it.each([
    ["sqlite", "sqlite:///:memory:", undefined],
    ["duckdb", "duckdb:///:memory:", true],
  ] as const)("applies read-only file options for %s", async (type, dsn, readonly) => {
    await start({ ...srcA, type, dsn, tools_read_only: true, query_timeout: 7 });
    const config = connect.mock.calls[0][2];
    expect(config.requireExistingFile).toBe(true);
    expect(config.readonly).toBe(readonly);
    expect(config.queryTimeoutSeconds).toBe(type === "sqlite" ? undefined : 7);
  });

  it("adds an eager source without touching the existing one", async () => {
    await start(srcA);

    manager.reload({ sources: [srcA, srcB] });
    // The new source is listed at once and connects in the background.
    expect(manager.getSourceIds()).toEqual(["a", "b"]);
    await manager.ensureConnected("b");

    expect(instances).toHaveLength(2);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    expect(manager.getConnector("a")).toBe(instances[0]);
    expect(manager.getConnector("b")).toBe(instances[1]);
    expect(manager.getAllSourceConfigs()).toEqual([srcA, srcB]);
    expect(errorSpy).toHaveBeenCalledWith("Configuration reloaded: 1 sources added, 0 changed, 0 removed.");
    expect(errorSpy).toHaveBeenCalledWith("Config reload: source 'b' connected.");
  });

  it("builds the base DSN once across lazy startup and login retries", async () => {
    const build = vi.spyOn(sourceDsn, "buildDSNFromSource");
    await start({ ...srcA, lazy: true, sslmode: "require" });
    const source = manager.config.sources.get("a")!;
    connect.mockRejectedValueOnce(new Error("offline"));
    await expect(manager.connect(source)).rejects.toThrow("offline");
    await manager.connect(source);
    expect(build).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls.map(([dsn]) => dsn)).toEqual(Array(2).fill(srcA.dsn + "?sslmode=require"));
  });

  it("registers a lazy source and connects it on first use", async () => {
    await start(srcA);

    manager.reload({ sources: [srcA, { ...srcB, lazy: true }] });
    expect(instances).toHaveLength(1);
    expect(manager.getSourceIds()).toEqual(["a", "b"]);

    await manager.ensureConnected("b");
    expect(instances).toHaveLength(2);
    expect(manager.getConnector("b")).toBe(instances[1]);
  });

  it("removes one source and leaves the other connected", async () => {
    await start(srcA, srcB);

    manager.reload({ sources: [srcB] });

    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(instances[1].disconnect).not.toHaveBeenCalled();
    expect(manager.getSourceIds()).toEqual(["b"]);
    expect(manager.getConnector()).toBe(instances[1]);
    expect(() => manager.getConnector("a")).toThrow("Source 'a' not found. Available sources: b");
    expect(errorSpy).toHaveBeenCalledWith("Configuration reloaded: 0 sources added, 0 changed, 1 removed.");
  });

  it("replaces a changed source, opening the new connection after the old one has closed", async () => {
    await start(srcA, srcB);
    let closed!: () => void;
    instances[0].disconnect.mockReturnValue(new Promise<void>((resolve) => { closed = resolve; }));

    manager.reload({ sources: [{ ...srcA, dsn: "postgres://u:p@new/a" }, srcB] });
    expect(errorSpy).toHaveBeenCalledWith("Configuration reloaded: 0 sources added, 1 changed, 0 removed.");
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);

    // The old connection is no longer served, and the new one waits for it to close.
    expect(() => manager.getConnector("a")).toThrow("Source 'a' not found");
    await Promise.resolve();
    expect(instances).toHaveLength(2);

    closed();
    await manager.ensureConnected("a");
    expect(instances).toHaveLength(3);
    expect(instances[2].connect.mock.calls[0][0]).toContain("@new/");
    expect(manager.getConnector("a")).toBe(instances[2]);
    expect(manager.getConnector("b")).toBe(instances[1]);
    expect(instances[1].disconnect).not.toHaveBeenCalled();
  });

  it("reorders sources without reconnecting them, so the first id becomes the default", async () => {
    await start(srcA, srcB);

    manager.reload({ sources: [srcB, srcA] });

    expect(manager.getSourceIds()).toEqual(["b", "a"]);
    expect(manager.getConnector()).toBe(instances[1]);
    expect(instances).toHaveLength(2);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    expect(instances[1].disconnect).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith("Configuration reloaded: 0 sources added, 0 changed, 0 removed.");
  });

  it("keeps the order the sources were given in, lazy or not", async () => {
    await start({ ...srcA, lazy: true }, srcB);

    expect(manager.getSourceIds()).toEqual(["a", "b"]);
    expect(manager.getSourceConfig()?.id).toBe("a");
  });

  it("connects what a failed start left unconnected when it is started again", async () => {
    connect.mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("refused"))
      .mockRejectedValueOnce(new Error("refused"));
    await expect(start(srcA, srcB)).rejects.toThrow("refused");

    // Still down: the retry says so instead of resolving.
    await expect(start(srcA, srcB)).rejects.toThrow("refused");
    expect(() => manager.getConnector("b")).toThrow();

    await start(srcA, srcB);
    expect(manager.getConnector("b")).toBe(instances[3]);
    // The source that did connect the first time keeps its connection.
    expect(manager.getConnector("a")).toBe(instances[0]);
    expect(instances).toHaveLength(4);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
  });

  it("keeps an added source that could not connect, and connects it on its next call", async () => {
    await start(srcA);
    connect.mockRejectedValueOnce(new Error("refused"));

    manager.reload({ sources: [srcA, srcB] });
    await vi.advanceTimersByTimeAsync(0);
    expect(errorSpy).toHaveBeenCalledWith("Source 'b' failed to connect: refused");
    expect(errorSpy).toHaveBeenCalledWith("Config reload: 'b' will retry on its next call.");

    expect(manager.getSourceIds()).toEqual(["a", "b"]);
    expect(manager.getConnector("a")).toBe(instances[0]);
    expect(() => manager.getConnector("b")).toThrow();

    await manager.ensureConnected("b");
    expect(manager.getConnector("b")).toBe(instances[2]);
  });

  it("shares one connection attempt between concurrent callers, and retries after a failure", async () => {
    await start({ ...srcA, lazy: true });
    expect(instances).toHaveLength(0);

    await Promise.all([manager.ensureConnected("a"), manager.ensureConnected("a"), manager.ensureConnected()]);
    expect(instances).toHaveLength(1);

    // A source that has no connection connects on the next call, and again after a failure.
    manager.reload({ sources: [{ ...srcA, dsn: "postgres://u:p@other/a", lazy: true }] });
    vi.mocked(loader.createConnector).mockResolvedValueOnce(null);
    await expect(manager.ensureConnected("a")).rejects.toThrow("No connector found");
    await manager.ensureConnected("a");
    expect(manager.getConnector("a")).toBe(instances[1]);
  });

  it("does not reconnect a removed source for a call that arrives while it is closing", async () => {
    await start(srcA, srcB);
    let closed!: () => void;
    instances[0].disconnect.mockReturnValue(new Promise<void>((resolve) => { closed = resolve; }));

    manager.reload({ sources: [srcB] });
    expect(instances[0].disconnect).toHaveBeenCalled();
    await expect(manager.ensureConnected("a")).rejects.toThrow("Source 'a' not found. Available sources: b");
    closed();

    expect(instances).toHaveLength(2);
    expect(manager.getSourceIds()).toEqual(["b"]);
  });

  it("serves the new tool names at once, while a removed source is still closing", async () => {
    const tools: ToolConfig[] = [{ name: "execute_sql", source: "a" }];
    await manager.start({ sources: [srcA, srcB], tools });
    const servedToolNames = (): string[] => manager.config.tools.definitions.map((definition) => definition.name);
    expect(servedToolNames()).toEqual(["execute_sql_a", "execute_sql_b", "search_objects_b"]);
    instances[1].disconnect.mockReturnValue(never());

    manager.reload({ sources: [srcA], tools });

    // One configuration is served: its single source drops the suffix, whatever
    // the removed source's connection is still doing.
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    expect(servedToolNames()).toEqual(["execute_sql"]);
    expect(manager.getConnector("a")).toBe(instances[0]);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
  });

  it("refuses a call made in the same step as the removal of an idle lazy source", async () => {
    await start(srcA, { ...srcB, lazy: true });
    expect(instances).toHaveLength(1);

    manager.reload({ sources: [srcA] });
    await expect(manager.ensureConnected("b")).rejects.toThrow("Source 'b' not found");
    expect(instances).toHaveLength(1);
  });

  it("closes a connection that was still opening when its source was removed", async () => {
    await start(srcA, { ...srcB, lazy: true });
    let release!: () => void;
    connect.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
    const connecting = manager.ensureConnected("b");
    await vi.advanceTimersByTimeAsync(0);
    expect(instances).toHaveLength(2);

    manager.reload({ sources: [srcA] });
    await expect(manager.ensureConnected("b")).rejects.toThrow("Source 'b' not found");
    release();
    await expect(connecting).rejects.toThrow("Source 'b' was replaced or removed by a configuration reload");

    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getSourceIds()).toEqual(["a"]);
    await manager.disconnect();
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
  });

  it("does not start a queued connect for a source that was replaced again while it waited", async () => {
    await start(srcA);
    let closed!: () => void;
    instances[0].disconnect.mockReturnValue(new Promise<void>((resolve) => { closed = resolve; }));

    // Two edits in a row: the first replacement is still waiting for the old
    // connection to close when the second replaces it.
    manager.reload({ sources: [{ ...srcA, dsn: "postgres://u:p@first/a" }] });
    manager.reload({ sources: [{ ...srcA, dsn: "postgres://u:p@second/a" }] });
    closed();
    await manager.ensureConnected("a");

    expect(instances).toHaveLength(2);
    expect(instances[1].connect.mock.calls[0][0]).toContain("@second/");
    expect(manager.getConnector("a")).toBe(instances[1]);
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("failed to connect"));
  });

  it("opens the new connection after 30 s when the old one has not closed", async () => {
    await start(srcA);
    instances[0].disconnect.mockReturnValue(never());

    manager.reload({ sources: [{ ...srcA, dsn: "postgres://u:p@new/a" }] });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(instances).toHaveLength(2);
    expect(manager.getConnector("a")).toBe(instances[1]);
  });
});

describe("ConnectorManager connect time limit", () => {
  const lazy = { ...srcA, lazy: true, connection_timeout: 5 };
  // Handle the rejection immediately, before advancing the clock past the deadline.
  const attempt = () => manager.ensureConnected().catch((error: unknown) => error);
  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  it.each([
    [5, 5, "connection_timeout"],
    [undefined, 30, "the default; set connection_timeout to change it"],
    [MAX_CONNECTION_TIMEOUT_SECONDS, MAX_CONNECTION_TIMEOUT_SECONDS, "connection_timeout"],
  ] as const)("allows the driver two seconds beyond connection_timeout=%s", async (timeout, seconds, origin) => {
    connect.mockImplementation(never);
    await start({ ...lazy, connection_timeout: timeout });
    const result = attempt();
    await vi.advanceTimersByTimeAsync(seconds * 1000 + 1_999);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    const message = `Did not finish connecting within ${seconds} s (${origin})`;
    expect(await result).toMatchObject({ code: "ETIMEDOUT", message });
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(() => manager.getConnector()).toThrow();
    const lines = errorSpy.mock.calls.filter(([line]) => line.includes("failed to connect"));
    expect(lines).toEqual([[`Source 'a' failed to connect: ${message}`]]);
  });

  it.each([
    ["sqlite", 5],
    ["duckdb", 5],
    ["postgres", MAX_CONNECTION_TIMEOUT_SECONDS + 1],
    ["postgres", 2_147_483],
    ["postgres", Infinity],
    ["postgres", NaN],
  ] as const)("skips the deadline for embedded engines or timer overflow (%s, %s)", async (type, timeout) => {
    connect.mockImplementation(() => delay(60_000));
    await start({ ...lazy, type, dsn: `${type}://u:p@h/a`, connection_timeout: timeout });
    const result = attempt();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBeUndefined();
    expect(manager.getConnector()).toBe(instances[0]);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
  });

  it("lets the driver's own timeout answer first", async () => {
    const error = Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:5432"), { code: "ETIMEDOUT" });
    connect.mockImplementation(async () => {
      await delay(5_000);
      throw error;
    });
    await start(lazy);
    const result = attempt();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await result).toBe(error);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["succeeds", "fails"])("discards a timed-out connection even if the login later %s", async (outcome) => {
    connect.mockImplementation(async () => {
      await delay(10_000);
      if (outcome === "fails") throw new Error("socket hang up");
    });
    await start(lazy);
    const result = attempt();
    await vi.advanceTimersByTimeAsync(0);
    if (outcome === "fails") instances[0].disconnect.mockRejectedValue(new Error("not connected"));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await result).toMatchObject({ code: "ETIMEDOUT" });
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(3_000);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(outcome === "succeeds" ? 2 : 1);
    expect(() => manager.getConnector()).toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes the tunnel and lets a retry proceed even if the discarded pool hangs", async () => {
    const { establish, close } = stubSSHTunnel();
    connect.mockImplementationOnce(never);
    await start({ ...lazy, ...BASTION });
    const result = attempt();
    await vi.advanceTimersByTimeAsync(0);
    instances[0].disconnect.mockImplementation(never);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await result).toMatchObject({ code: "ETIMEDOUT" });
    expect(establish).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
    expect(manager.config.sources.get("a")?.connection).toBeUndefined();

    await manager.ensureConnected();
    expect(manager.getConnector()).toBe(instances[1]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind on success", async () => {
    await start(srcA);
    expect(manager.getConnector()).toBe(instances[0]);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["oracle", "oracle://u:p@h:1521/svc"],
    ["clickhouse", "clickhouse://u:p@h:8123/db"],
  ] as const)("lifts the deadline when %s starts its init script", async (type, dsn) => {
    connect.mockImplementation(async (_dsn, _script, config) => {
      await delay(6_000);
      config.onInitScriptStart?.();
      await delay(60_000);
    });
    await start({ ...lazy, type, dsn, init_script: "CREATE TABLE t AS SELECT 1" });
    const result = attempt();
    await vi.advanceTimersByTimeAsync(66_000);
    expect(await result).toBeUndefined();
    expect(manager.getConnector()).toBe(instances[0]);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
  });

  it("preserves a late init script error", async () => {
    const failure = new Error("ORA-00942: table or view does not exist");
    connect.mockImplementation(async (_dsn, _script, config) => {
      config.onInitScriptStart?.();
      await delay(60_000);
      throw failure;
    });
    await start({ ...lazy, type: "oracle", dsn: "oracle://u:p@h:1521/svc", init_script: "SELECT 1" });
    const result = attempt();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBe(failure);
  });

  const network = CONNECTOR_TYPES.filter((type) => type !== "sqlite" && type !== "duckdb");
  it.each(network)("limits %s login before any script starts", async (type) => {
    connect.mockImplementation(never);
    const init_script = isSqlConnectorType(type) ? "SELECT 1" : undefined;
    await start({ ...lazy, type, dsn: `${type}://u:p@h/a`, init_script });
    const result = attempt();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await result).toMatchObject({ code: "ETIMEDOUT" });
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
  });

  it("stops startup when an eager source runs out of time", async () => {
    connect.mockImplementation(never);
    const result = start({ ...srcA, connection_timeout: 5 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await result).toMatchObject({ code: "ETIMEDOUT" });
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
  });
});
