import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { ConnectorManager, type Source } from "../manager.js";
import { ConnectorRegistry, type Connector, type ConnectorConfig } from "../interface.js";
import { SSHTunnel } from "../../utils/ssh-tunnel.js";
import type { SourceConfig, ToolConfig } from "../../types/config.js";
import { MAX_CONNECTION_TIMEOUT_SECONDS } from "../../utils/connect-timeout.js";
import { homedir } from "os";
import { join } from "path";

const mocks = vi.hoisted(() => ({
  generateRdsAuthToken: vi.fn(),
  parseSSHConfig: vi.fn(),
  looksLikeSSHAlias: vi.fn(),
  getDefaultSSHConfigPath: vi.fn(() => join(homedir(), '.ssh', 'config')),
}));

vi.mock("../../utils/aws-rds-signer.js", () => ({
  generateRdsAuthToken: mocks.generateRdsAuthToken,
}));

vi.mock("../../utils/ssh-config-parser.js", () => ({
  parseSSHConfig: mocks.parseSSHConfig,
  looksLikeSSHAlias: mocks.looksLikeSSHAlias,
  getDefaultSSHConfigPath: mocks.getDefaultSSHConfigPath,
}));

/** Publish `sources` as the first configuration, as startup does: the eager ones are connected. */
async function start(manager: ConnectorManager, sources: SourceConfig[]): Promise<void> {
  await manager.start({ sources });
}

/** Reload to `sources`, as an edit of the configuration file does. */
function reload(manager: ConnectorManager, sources: SourceConfig[], tools?: ToolConfig[]): void {
  manager.reload({ sources, tools });
}

/** A postgres source behind an SSH host; override to vary the SSH fields. */
function sshSource(overrides: Partial<SourceConfig> = {}): SourceConfig {
  return {
    id: "test",
    type: "postgres",
    dsn: "postgres://user:pass@db.internal:5432/mydb",
    ssh_host: "mybastion",
    ...overrides,
  };
}

/** SSH fields for a bastion addressed directly (not an ~/.ssh/config alias), with password auth. */
const BASTION = { ssh_host: "bastion.example.com", ssh_user: "ubuntu", ssh_password: "secret" };

const AWS_IAM_TOKEN_REFRESH_MS = 14 * 60 * 1000;

/** The SSH tunnels a manager holds, read off its private per-source state. */
function tunnelsOf(manager: ConnectorManager): SSHTunnel[] {
  const sources: Map<string, Source> = (manager as any).sources;
  return [...sources.values()].flatMap((source) => source.connection?.tunnel ?? []);
}

/** A MySQL source that rotates its pool on the IAM refresh timer. */
function makeIamSource(dsn = "mysql://dbuser:ignored@mydb.abc123.eu-west-1.rds.amazonaws.com:3306/mydb"): SourceConfig {
  return { id: "mysql_iam", type: "mysql", dsn, aws_iam_auth: true, aws_region: "eu-west-1" };
}

/** Replace the registry with a prototype whose clones are recorded, one per connect attempt. */
function stubConnectorRegistry(id = "mysql") {
  const instances: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = [];
  const prototype = {
    id,
    clone: () => {
      const instance = {
        id,
        connect: vi.fn().mockResolvedValue(undefined),
        disconnect: vi.fn().mockResolvedValue(undefined),
      };
      instances.push(instance);
      return instance;
    },
  };
  vi.spyOn(ConnectorRegistry, "getConnectorForDSN").mockReturnValue(prototype as any);
  return instances;
}

/** A tunnel through a directly addressed bastion that opens on local port 55555 and closes cleanly. */
function stubSSHTunnel() {
  mocks.looksLikeSSHAlias.mockReturnValue(false);
  return {
    establishSpy: vi
      .spyOn(SSHTunnel.prototype, "establish")
      .mockResolvedValue({ localPort: 55555, targetHost: "db.internal", targetPort: 5432 }),
    closeSpy: vi.spyOn(SSHTunnel.prototype, "close").mockResolvedValue(undefined),
  };
}

describe("ConnectorManager SSH config resolution", () => {
  // Stop at tunnel establishment and capture the merged SSH config handed to it.
  let establishSpy: MockInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    // An agent socket exported in the developer's shell would satisfy SSH auth
    vi.stubEnv("SSH_AUTH_SOCK", "");
    establishSpy = vi
      .spyOn(SSHTunnel.prototype, "establish")
      .mockRejectedValue(new Error("stop after config resolution"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    ["postgres", 5432],
    ["mysql", 3306],
    ["mariadb", 3306],
    ["sqlserver", 1433],
  ] as const)("targets the default %s port when the DSN omits it", async (type, targetPort) => {
    mocks.looksLikeSSHAlias.mockReturnValue(false);
    const source = sshSource({ ...BASTION, type, dsn: `${type}://user:pass@db.internal/mydb` });
    await expect(start(new ConnectorManager(), [source])).rejects.toThrow("stop after config resolution");
    expect(establishSpy.mock.calls[0][1]).toEqual({ targetHost: "db.internal", targetPort });
  });

  it("should resolve an alias from ~/.ssh/config and let explicit TOML fields override its values", async () => {
    mocks.looksLikeSSHAlias.mockReturnValue(true);
    mocks.parseSSHConfig.mockReturnValue({
      host: "bastion.example.com",
      port: 2222,
      username: "ubuntu",
      privateKey: "/home/user/.ssh/id_rsa",
    });

    const manager = new ConnectorManager();
    const source = sshSource({
      ssh_user: "override-user",
      ssh_port: 3333,
      ssh_key: "/custom/key",
    });

    await expect(start(manager, [source])).rejects.toThrow("stop after config resolution");

    expect(mocks.looksLikeSSHAlias).toHaveBeenCalledWith("mybastion");
    expect(mocks.parseSSHConfig).toHaveBeenCalledWith("mybastion", expect.stringContaining(".ssh/config"));

    // Explicit TOML fields win over the resolved SSH config values;
    // the host still comes from the resolved alias.
    expect(establishSpy).toHaveBeenCalledTimes(1);
    expect(establishSpy.mock.calls[0][0]).toMatchObject({
      host: "bastion.example.com",
      username: "override-user",
      port: 3333,
      privateKey: "/custom/key",
    });
  });

  it("should throw when SSH alias not found and no ssh_user provided", async () => {
    mocks.looksLikeSSHAlias.mockReturnValue(true);
    mocks.parseSSHConfig.mockReturnValue(null);

    await expect(start(new ConnectorManager(), [sshSource({ ssh_host: "unknown-alias" })])).rejects.toThrow(
      "SSH tunnel requires ssh_user (or a matching Host entry in ~/.ssh/config with User)"
    );
  });

  it.each([
    ["rejects", "", false],
    ["accepts", "/tmp/agent.sock", true],
  ])(
    "%s an alias with no key or password when SSH_AUTH_SOCK is %j",
    async (_verb, authSock, reachesTunnel) => {
      vi.stubEnv("SSH_AUTH_SOCK", authSock);
      mocks.looksLikeSSHAlias.mockReturnValue(true);
      mocks.parseSSHConfig.mockReturnValue({
        host: "bastion.example.com",
        username: "ubuntu",
        // No privateKey, no password
      });

      const attempt = start(new ConnectorManager(), [sshSource()]);
      if (reachesTunnel) {
        await expect(attempt).rejects.toThrow("stop after config resolution");
        expect(establishSpy).toHaveBeenCalledTimes(1);
      } else {
        await expect(attempt).rejects.toThrow(
          "SSH tunnel requires either ssh_password or ssh_key (or a matching Host entry in ~/.ssh/config with IdentityFile, or an SSH agent via ssh_agent or SSH_AUTH_SOCK)"
        );
        expect(establishSpy).not.toHaveBeenCalled();
      }
    }
  );

  it("should mark a key resolved from ~/.ssh/config as discovered, but not an explicit ssh_key", async () => {
    mocks.looksLikeSSHAlias.mockReturnValue(true);
    mocks.parseSSHConfig.mockReturnValue({
      host: "bastion.example.com",
      username: "ubuntu",
      privateKey: "/home/user/.ssh/id_rsa",
      privateKeyDiscovered: true,
    });

    await expect(start(new ConnectorManager(), [sshSource()])).rejects.toThrow();
    expect(establishSpy.mock.calls[0][0]).toMatchObject({
      privateKey: "/home/user/.ssh/id_rsa",
      privateKeyDiscovered: true,
    });

    await expect(
      start(new ConnectorManager(), [sshSource({ ssh_key: "/custom/key" })])
    ).rejects.toThrow();
    expect(establishSpy.mock.calls[1][0]).toMatchObject({ privateKey: "/custom/key" });
    expect(establishSpy.mock.calls[1][0].privateKeyDiscovered).toBeFalsy();
  });

  it.each([
    ["an agent", { ssh_agent: "/tmp/configured.sock" }, { agent: "/tmp/configured.sock", port: 22 }],
    ["a key", { ssh_key: "/custom/key", ssh_port: 2222 }, { privateKey: "/custom/key", port: 2222 }],
    ["a password", { ssh_password: "secret" }, { password: "secret", port: 22 }],
  ] as const)("opens a tunnel to the DSN host and port via a direct bastion using %s", async (_, ssh, expected) => {
    mocks.looksLikeSSHAlias.mockReturnValue(false);

    const source = sshSource({
      dsn: "postgres://user:pass@db.internal:6543/mydb",
      ssh_host: "bastion.example.com",
      ssh_user: "ubuntu",
      ...ssh,
    });

    // Fails at tunnel establishment, not at config resolution
    await expect(start(new ConnectorManager(), [source])).rejects.toThrow("stop after config resolution");
    expect(mocks.looksLikeSSHAlias).toHaveBeenCalledWith("bastion.example.com");
    expect(mocks.parseSSHConfig).not.toHaveBeenCalled();
    expect(establishSpy).toHaveBeenCalledTimes(1);
    expect(establishSpy).toHaveBeenCalledWith(
      expect.objectContaining({ host: "bastion.example.com", username: "ubuntu", ...expected }),
      { targetHost: "db.internal", targetPort: 6543 }
    );
  });

  it("should pass ssh_host_key_fingerprint to the tunnel as parsed fingerprints", async () => {
    mocks.looksLikeSSHAlias.mockReturnValue(false);

    const source = sshSource({
      ...BASTION,
      ssh_host_key_fingerprint:
        "SHA256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftIo=, SHA256:uHtki2pkZT4d2BuULczrQG9tX+r2jFENlykATFpBKFY",
    });

    await expect(start(new ConnectorManager(), [source])).rejects.toThrow("stop after config resolution");
    expect(establishSpy.mock.calls[0][0].hostKeyFingerprints).toEqual([
      "SHA256:DT88oTIJ4H9FTFTEGBrizZlwHO/JGJ6tDC9MV8hftIo",
      "SHA256:uHtki2pkZT4d2BuULczrQG9tX+r2jFENlykATFpBKFY",
    ]);
  });

  it("should leave hostKeyFingerprints unset when no fingerprint is configured", async () => {
    mocks.looksLikeSSHAlias.mockReturnValue(false);

    await expect(start(new ConnectorManager(), [sshSource(BASTION)])).rejects.toThrow(
      "stop after config resolution"
    );
    expect(establishSpy.mock.calls[0][0].hostKeyFingerprints).toBeUndefined();
  });
});

describe("ConnectorManager IAM DSN rewrite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should inject encoded IAM token, preserve query params, and force sslmode=require", async () => {
    mocks.generateRdsAuthToken.mockResolvedValue("token with spaces/+?=");

    const manager = new ConnectorManager();
    const source: SourceConfig = {
      id: "mysql_iam",
      type: "mysql",
      host: "mydb.abc123.eu-west-1.rds.amazonaws.com",
      port: 3306,
      database: "mydb",
      user: "dbuser@example.com",
      aws_iam_auth: true,
      aws_region: "eu-west-1",
      aws_profile: "ngqa",
      dsn: "mysql://dbuser%40example.com:ignored@mydb.abc123.eu-west-1.rds.amazonaws.com:3306/mydb?connectTimeout=5000&sslmode=disable",
    };

    const dsn = await (manager as any).buildConnectionDSN(source, {});

    expect(mocks.generateRdsAuthToken).toHaveBeenCalledWith({
      hostname: "mydb.abc123.eu-west-1.rds.amazonaws.com",
      port: 3306,
      username: "dbuser@example.com",
      region: "eu-west-1",
      profile: "ngqa",
    });
    expect(dsn).toContain("mysql://dbuser%40example.com:token%20with%20spaces%2F%2B%3F%3D@");
    expect(dsn).toContain("connectTimeout=5000");
    expect(dsn).toContain("sslmode=require");
    expect(dsn).not.toContain("sslmode=disable");
  });

  it("should keep the brackets of an IPv6 host", async () => {
    mocks.generateRdsAuthToken.mockResolvedValue("token");

    const source = makeIamSource("mysql://dbuser:ignored@[2001:db8::10]:3306/mydb");
    const dsn = await (new ConnectorManager() as any).buildConnectionDSN(source, {});

    expect(mocks.generateRdsAuthToken).toHaveBeenCalledWith(expect.objectContaining({ hostname: "2001:db8::10" }));
    expect(dsn).toContain("@[2001:db8::10]:3306/mydb");
  });
});

describe("ConnectorManager PostgreSQL pool configuration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes pool_max_connections to the connector", async () => {
    const instances = stubConnectorRegistry("postgres");

    const manager = new ConnectorManager();
    await start(manager, [{
      id: "postgres",
      type: "postgres",
      dsn: "postgres://user:pass@localhost:5432/db",
      pool_max_connections: 5,
    }]);

    expect(instances[0].connect).toHaveBeenCalledWith(
      expect.any(String),
      undefined,
      expect.objectContaining({ poolMaxConnections: 5 })
    );
  });
});

describe("ConnectorManager IAM refresh recovery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("should stop refreshing a source whose IAM refresh failed and recover it once credentials are valid again", async () => {
    const instances = stubConnectorRegistry();
    mocks.generateRdsAuthToken.mockResolvedValueOnce("token-1");

    const manager = new ConnectorManager();
    await start(manager, [makeIamSource()]);
    expect(instances).toHaveLength(1);
    expect(manager.getConnector("mysql_iam")).toBe(instances[0]);

    // Refresh tick fires while the SSO session is expired: minting the token throws.
    const logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(2);
    // Logged as every failed connect is, in one line, and the refresh adds what it cost.
    const logged = logSpy.mock.calls.filter(([first]) => /failed to connect|token refresh/.test(String(first)));
    expect(logged).toEqual([
      ["Source 'mysql_iam' failed to connect: SSO session expired"],
      ["AWS IAM token refresh: source 'mysql_iam' has no connection now, and reconnects on its next call."],
    ]);

    // The timer must not be re-armed for a source that is no longer connected. (The
    // previous implementation re-armed here and then returned at the guard on every
    // later tick, so the token call count alone cannot tell the two apart.)
    expect(vi.getTimerCount()).toBe(0);
    // No further ticks: reconnection is driven by the next tool call.
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS * 3);
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(2);

    // The source stays known and is still listed as available, because a tool call
    // will retry the connection. Before the fix this threw "Source 'mysql_iam' not
    // found. Available sources: mysql_iam" and there was no way back.
    expect(manager.getSourceIds()).toEqual(["mysql_iam"]);

    // Still broken: the next tool call surfaces the real cause, not "not found".
    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await expect(manager.ensureConnected("mysql_iam")).rejects.toThrow("SSO session expired");

    // User re-authenticates: the next tool call reconnects transparently.
    mocks.generateRdsAuthToken.mockResolvedValueOnce("token-2");
    await manager.ensureConnected("mysql_iam");
    expect(instances).toHaveLength(2);
    expect(manager.getConnector("mysql_iam")).toBe(instances[1]);
    expect(instances[1].connect).toHaveBeenCalledWith(
      expect.stringContaining("token-2"),
      undefined,
      expect.any(Object)
    );

    // Refresh rotation resumes for the recovered connection.
    mocks.generateRdsAuthToken.mockResolvedValueOnce("token-3");
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances).toHaveLength(3);
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getConnector("mysql_iam")).toBe(instances[2]);

    await manager.disconnect();
  });

  it("should keep serving through a refresh when closing the old pool hangs", async () => {
    const instances = stubConnectorRegistry();
    mocks.generateRdsAuthToken.mockResolvedValue("token");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const manager = new ConnectorManager();
    await start(manager, [makeIamSource()]);
    // mysql2's pool.end() never settles while one of its connections is stuck.
    instances[0].disconnect.mockReturnValue(new Promise<void>(() => {}));

    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);

    // The replacement is already serving; the stuck close does not hold the source.
    expect(instances).toHaveLength(2);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getConnector("mysql_iam")).toBe(instances[1]);

    // The close is abandoned after its time limit instead of being awaited forever.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(errorSpy).toHaveBeenCalledWith(
      "Error closing the replaced connection for source 'mysql_iam':",
      expect.objectContaining({ message: expect.stringContaining("timed out") })
    );

    // Rotation carries on from the replacement.
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances).toHaveLength(3);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getConnector("mysql_iam")).toBe(instances[2]);

    await manager.disconnect();
  });

  it("should not lose the source when closing the old pool throws", async () => {
    const instances = stubConnectorRegistry();
    mocks.generateRdsAuthToken.mockResolvedValue("token");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const manager = new ConnectorManager();
    await start(manager, [makeIamSource()]);
    instances[0].disconnect.mockRejectedValue(new Error("Connection lost: The server closed the connection."));

    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);

    expect(instances).toHaveLength(2);
    expect(manager.getConnector("mysql_iam")).toBe(instances[1]);
    expect(errorSpy).toHaveBeenCalledWith(
      "Error closing the replaced connection for source 'mysql_iam':",
      expect.objectContaining({ message: expect.stringContaining("Connection lost") })
    );

    // Later refreshes rotate the live connector; the broken one is never closed again.
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances).toHaveLength(3);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getConnector("mysql_iam")).toBe(instances[2]);

    await manager.disconnect();
  });

  it("should fall back to lazy reconnection when the refresh fails and the old pool will not close", async () => {
    const instances = stubConnectorRegistry();
    mocks.generateRdsAuthToken.mockResolvedValueOnce("token-1");
    vi.spyOn(console, "error").mockImplementation(() => {});

    const manager = new ConnectorManager();
    await start(manager, [makeIamSource()]);
    instances[0].disconnect.mockReturnValue(new Promise<void>(() => {}));

    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);

    // The old pool is retired without waiting for it, so the next tool call can
    // reconnect straight away.
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    mocks.generateRdsAuthToken.mockResolvedValueOnce("token-2");
    await manager.ensureConnected("mysql_iam");
    expect(instances).toHaveLength(2);
    expect(manager.getConnector("mysql_iam")).toBe(instances[1]);

    await manager.disconnect();
  });

  it("should open the replacement SSH tunnel before closing the old one", async () => {
    const instances = stubConnectorRegistry();
    mocks.generateRdsAuthToken.mockResolvedValue("token");
    mocks.looksLikeSSHAlias.mockReturnValue(false);
    const tunnels: SSHTunnel[] = [];
    vi.spyOn(SSHTunnel.prototype, "establish").mockImplementation(async function (this: SSHTunnel) {
      tunnels.push(this);
      return { localPort: 55000 + tunnels.length, targetHost: "mydb", targetPort: 3306 };
    });
    const closed: SSHTunnel[] = [];
    vi.spyOn(SSHTunnel.prototype, "close").mockImplementation(async function (this: SSHTunnel) {
      closed.push(this);
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const manager = new ConnectorManager();
    await start(manager, [{ ...makeIamSource(), ...BASTION }]);
    instances[0].disconnect.mockRejectedValue(new Error("Connection lost"));

    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);

    // The new connector goes through the new tunnel; the old tunnel is closed even
    // though the old pool failed to close, and the new tunnel stays registered.
    expect(tunnels).toHaveLength(2);
    expect(instances[1].connect.mock.calls[0][0]).toContain("127.0.0.1:55002");
    expect(manager.getConnector("mysql_iam")).toBe(instances[1]);
    expect(closed).toEqual([tunnels[0]]);
    expect(tunnelsOf(manager)).toHaveLength(1);
    expect(tunnelsOf(manager)[0]).toBe(tunnels[1]);

    // A failed refresh closes both its own tunnel and the one it was replacing.
    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(closed).toEqual([tunnels[0], tunnels[1]]);
    expect(tunnelsOf(manager)).toHaveLength(0);

    await manager.disconnect();
  });

  it("should close the SSH tunnel when the database connection fails so a retry does not leak it", async () => {
    const instances = stubConnectorRegistry();
    const { establishSpy, closeSpy } = stubSSHTunnel();
    const prototype = ConnectorRegistry.getConnectorForDSN("postgres://x") as any;
    const originalClone = prototype.clone;
    prototype.clone = () => {
      const instance = originalClone();
      instance.connect.mockRejectedValue(new Error("password authentication failed"));
      return instance;
    };

    const manager = new ConnectorManager();
    await start(manager, [sshSource({ id: "pg_ssh", ...BASTION, lazy: true })]);

    await expect(manager.ensureConnected("pg_ssh")).rejects.toThrow("password authentication failed");
    expect(establishSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(tunnelsOf(manager)).toHaveLength(0);

    // A retry opens exactly one new tunnel and, on failure, closes that one too.
    await expect(manager.ensureConnected("pg_ssh")).rejects.toThrow("password authentication failed");
    expect(establishSpy).toHaveBeenCalledTimes(2);
    expect(closeSpy).toHaveBeenCalledTimes(2);
    expect(tunnelsOf(manager)).toHaveLength(0);
    expect(instances).toHaveLength(2);
  });

  it("should close the SSH tunnel when no connector accepts the DSN after the tunnel is up", async () => {
    const { establishSpy, closeSpy } = stubSSHTunnel();
    vi.spyOn(ConnectorRegistry, "getConnectorForDSN").mockReturnValue(null);

    const manager = new ConnectorManager();

    await expect(start(manager, [sshSource({ id: "pg_ssh", ...BASTION })])).rejects.toThrow("No connector found");
    expect(establishSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(tunnelsOf(manager)).toHaveLength(0);
  });

  it("should tunnel a DSN whose password has raw special characters, leaving it as written", async () => {
    // new URL() rejects this DSN ('#' starts a fragment, leaving an invalid
    // port), so it used to connect directly but fail once ssh_host was set.
    const instances = stubConnectorRegistry();
    const { establishSpy } = stubSSHTunnel();
    vi.spyOn(console, "error").mockImplementation(() => {});

    const manager = new ConnectorManager();
    await start(manager, [
      sshSource({ id: "pg_ssh", dsn: "postgres://user:pa#ss@db.internal/mydb?sslmode=require", ...BASTION }),
    ]);

    expect(establishSpy.mock.calls[0][1]).toEqual({ targetHost: "db.internal", targetPort: 5432 });
    expect(instances[0].connect.mock.calls[0][0]).toBe(
      "postgres://user:pa#ss@127.0.0.1:55555/mydb?sslmode=require"
    );

    await manager.disconnect();
  });

  // Every registered source can serve or reconnect, so a source that is known
  // but unusable no longer exists; only an unknown id is "not found".
  it("should list the registered sources when asked for one it does not have", async () => {
    stubConnectorRegistry();
    const manager = new ConnectorManager();
    await start(manager, [{ id: "alive", type: "postgres", dsn: "postgres://user:pass@localhost:5432/db", lazy: true }]);

    expect(() => manager.getConnector("dead")).toThrow(
      /^Source 'dead' not found\. Available sources: alive$/
    );
  });
});

describe("PostgreSQL IAM authentication on demand", () => {
  const source: SourceConfig = {
    id: "production", type: "postgres", host: "db.example.com", port: 5432,
    database: "db", user: "db_user", aws_iam_auth: true,
    aws_region: "us-east-1", aws_profile: "production", lazy: true,
  };
  let manager: ConnectorManager;
  let config: ConnectorConfig;
  let dsn: string;
  const disconnect = vi.fn();
  const connect = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.generateRdsAuthToken.mockReset().mockResolvedValue("token");
    connect.mockReset().mockImplementation(async (value: string, _init: string, options: ConnectorConfig) => {
      dsn = value;
      config = options;
      await options.password?.();
    });
    manager = new ConnectorManager();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(ConnectorRegistry, "getConnectorForDSN").mockReturnValue({
      clone: () => ({
        id: "postgres", disconnect, connect,
      }),
    } as unknown as Connector);
  });

  afterEach(async () => {
    await manager.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("authenticates new connections, never refreshes an idle source on a timer", async () => {
    await start(manager, [source]);
    expect(mocks.generateRdsAuthToken).not.toHaveBeenCalled();
    await manager.ensureConnected(source.id);
    expect(config.password).toBeTypeOf("function");
    expect(dsn).not.toContain("token");
    expect(dsn).toContain("sslmode=require");
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(disconnect).not.toHaveBeenCalled();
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

  it("retries failed initial authentication only when another request arrives", async () => {
    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await start(manager, [source]);
    await expect(manager.ensureConnected(source.id)).rejects.toThrow("SSO session expired");
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(1);
    await Promise.all(Array.from({ length: 8 }, () => manager.ensureConnected(source.id)));
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(2);
    expect(manager.getSourceIds()).toEqual([source.id]);
    expect(manager.getConnector(source.id)).toBeDefined();
  });

  it("signs the original endpoint through SSH and cleans up a failed authentication", async () => {
    mocks.looksLikeSSHAlias.mockReturnValue(false);
    vi.spyOn(SSHTunnel.prototype, "establish").mockResolvedValue({
      localPort: 15432, localHost: "127.0.0.1",
    } as any);
    const close = vi.spyOn(SSHTunnel.prototype, "close").mockResolvedValue();
    mocks.generateRdsAuthToken.mockRejectedValueOnce(new Error("SSO session expired"));
    await start(manager, [{ ...source, sslmode: "verify-full",
      ssh_host: "bastion.example.com", ssh_user: "user", ssh_key: "/fake/key" }]);
    await expect(manager.ensureConnected(source.id)).rejects.toThrow("SSO session expired");
    expect(close).toHaveBeenCalledTimes(1);
    await manager.ensureConnected(source.id);
    expect(dsn).toContain("127.0.0.1:15432");
    expect(dsn).toContain("sslmode=verify-full");
    expect(mocks.generateRdsAuthToken).toHaveBeenLastCalledWith({
      hostname: "db.example.com", port: 5432, username: "db_user",
      region: "us-east-1", profile: "production",
    });
  });

  it("shares a still-running credential helper after an initial socket timeout", async () => {
    let finishLogin!: (token: string) => void;
    mocks.generateRdsAuthToken.mockReturnValueOnce(new Promise<string>(resolve => { finishLogin = resolve; }));
    connect.mockImplementationOnce(async (_dsn, _init, options: ConnectorConfig) => {
      void options.password!().catch(() => {});
      throw new Error("Connection timeout");
    });
    await start(manager, [source]);
    await expect(manager.ensureConnected(source.id)).rejects.toThrow("Connection timeout");
    const retry = manager.ensureConnected(source.id);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    expect(mocks.generateRdsAuthToken).toHaveBeenCalledTimes(1);
    finishLogin("token");
    await retry;
    expect(manager.getConnector(source.id)).toBeDefined();
  });
});

describe("ConnectorManager sources across a reload", () => {
  const srcA: SourceConfig = { id: "a", type: "postgres", dsn: "postgres://u:p@h/a" };
  const srcB: SourceConfig = { id: "b", type: "postgres", dsn: "postgres://u:p@h/b" };

  let instances: ReturnType<typeof stubConnectorRegistry>;
  let manager: ConnectorManager;
  let errorSpy: MockInstance;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    instances = stubConnectorRegistry("postgres");
    manager = new ConnectorManager();
  });

  afterEach(async () => {
    await manager.disconnect();
    vi.restoreAllMocks();
  });

  /** Make the next connector's connect() wait until the returned function is called. */
  function holdNextConnect(): () => void {
    let release!: () => void;
    const held = {
      id: "postgres",
      connect: vi.fn(() => new Promise<void>((resolve) => { release = resolve; })),
      disconnect: vi.fn().mockResolvedValue(undefined),
    };
    vi.mocked(ConnectorRegistry.getConnectorForDSN).mockReturnValueOnce({
      id: "postgres",
      clone: () => {
        instances.push(held);
        return held;
      },
    } as any);
    return () => release();
  }

  it("adds an eager source without touching the existing one", async () => {
    await start(manager, [srcA]);

    reload(manager, [srcA, srcB]);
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

  it("registers a lazy source and connects it on first use", async () => {
    await start(manager, [srcA]);

    reload(manager, [srcA, { ...srcB, lazy: true }]);
    expect(instances).toHaveLength(1);
    expect(manager.getSourceIds()).toEqual(["a", "b"]);

    await manager.ensureConnected("b");
    expect(instances).toHaveLength(2);
    expect(manager.getConnector("b")).toBe(instances[1]);
  });

  it("removes one source and leaves the other connected", async () => {
    await start(manager, [srcA, srcB]);

    reload(manager, [srcB]);

    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(instances[1].disconnect).not.toHaveBeenCalled();
    expect(manager.getSourceIds()).toEqual(["b"]);
    expect(manager.getConnector()).toBe(instances[1]);
    expect(() => manager.getConnector("a")).toThrow("Source 'a' not found");
    expect(errorSpy).toHaveBeenCalledWith("Configuration reloaded: 0 sources added, 0 changed, 1 removed.");
  });

  it("replaces a changed source, opening the new connection after the old one has closed", async () => {
    await start(manager, [srcA, srcB]);
    let closed!: () => void;
    instances[0].disconnect.mockReturnValue(new Promise<void>((resolve) => { closed = resolve; }));

    reload(manager, [{ ...srcA, dsn: "postgres://u:p@new/a" }, srcB]);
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
    await start(manager, [srcA, srcB]);

    reload(manager, [srcB, srcA]);

    expect(manager.getSourceIds()).toEqual(["b", "a"]);
    expect(manager.getConnector()).toBe(instances[1]);
    expect(instances).toHaveLength(2);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    expect(instances[1].disconnect).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith("Configuration reloaded: 0 sources added, 0 changed, 0 removed.");
  });

  // Eager sources used to be registered ahead of lazy ones, which made the
  // default source depend on which sources were lazy.
  it("keeps the order the sources were given in, lazy or not", async () => {
    await start(manager, [{ ...srcA, lazy: true }, srcB]);

    expect(manager.getSourceIds()).toEqual(["a", "b"]);
    expect(manager.getSourceConfig()?.id).toBe("a");
  });

  // The failed start leaves its configuration live, so the second one finds the
  // same source objects there. They still have to be connected.
  it("connects what a failed start left unconnected when it is started again", async () => {
    vi.mocked(ConnectorRegistry.getConnectorForDSN)
      .mockReturnValueOnce(ConnectorRegistry.getConnectorForDSN(srcA.dsn!))
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(null);
    await expect(start(manager, [srcA, srcB])).rejects.toThrow("No connector found");

    // Still down: the retry says so instead of resolving.
    await expect(start(manager, [srcA, srcB])).rejects.toThrow("No connector found");
    expect(() => manager.getConnector("b")).toThrow();

    await start(manager, [srcA, srcB]);
    expect(manager.getConnector("b")).toBe(instances[1]);
    // The source that did connect the first time keeps its connection.
    expect(manager.getConnector("a")).toBe(instances[0]);
    expect(instances).toHaveLength(2);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
  });

  // A reload is about the file. A database that is down is the source's
  // problem: the source is served, and its next call tries again.
  it("keeps an added source that could not connect, and connects it on its next call", async () => {
    await start(manager, [srcA]);
    vi.mocked(ConnectorRegistry.getConnectorForDSN).mockReturnValueOnce({
      id: "postgres",
      clone: () => ({ id: "postgres", connect: vi.fn().mockRejectedValue(new Error("refused")), disconnect: vi.fn() }),
    } as any);

    reload(manager, [srcA, srcB]);
    await vi.waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith("Source 'b' failed to connect: refused")
    );
    expect(errorSpy).toHaveBeenCalledWith("Config reload: 'b' will retry on its next call.");

    expect(manager.getSourceIds()).toEqual(["a", "b"]);
    expect(manager.getConnector("a")).toBe(instances[0]);
    expect(() => manager.getConnector("b")).toThrow();

    await manager.ensureConnected("b");
    expect(manager.getConnector("b")).toBe(instances[1]);
  });

  it("shares one connection attempt between concurrent callers, and retries after a failure", async () => {
    await start(manager, [{ ...srcA, lazy: true }]);
    expect(instances).toHaveLength(0);

    await Promise.all([manager.ensureConnected("a"), manager.ensureConnected("a"), manager.ensureConnected()]);
    expect(instances).toHaveLength(1);

    // A source that has no connection connects on the next call, and again after a failure.
    reload(manager, [{ ...srcA, dsn: "postgres://u:p@other/a", lazy: true }]);
    vi.mocked(ConnectorRegistry.getConnectorForDSN).mockReturnValueOnce(null);
    await expect(manager.ensureConnected("a")).rejects.toThrow("No connector found");
    await manager.ensureConnected("a");
    expect(manager.getConnector("a")).toBe(instances[1]);
  });

  it("does not reconnect a removed source for a call that arrives while it is closing", async () => {
    await start(manager, [srcA, srcB]);
    let closed!: () => void;
    instances[0].disconnect.mockReturnValue(new Promise<void>((resolve) => { closed = resolve; }));

    reload(manager, [srcB]);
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
    instances[1].disconnect.mockReturnValue(new Promise<void>(() => {}));

    reload(manager, [srcA], tools);

    // One configuration is served: its single source drops the suffix, whatever
    // the removed source's connection is still doing.
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    expect(servedToolNames()).toEqual(["execute_sql"]);
    expect(manager.getConnector("a")).toBe(instances[0]);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
  });

  it("refuses a call made in the same step as the removal of an idle lazy source", async () => {
    await start(manager, [srcA, { ...srcB, lazy: true }]);
    expect(instances).toHaveLength(1);

    reload(manager, [srcA]);
    await expect(manager.ensureConnected("b")).rejects.toThrow("Source 'b' not found");
    expect(instances).toHaveLength(1);
  });

  it("closes a connection that was still opening when its source was removed", async () => {
    await start(manager, [srcA, { ...srcB, lazy: true }]);
    const release = holdNextConnect();
    const connecting = manager.ensureConnected("b");
    await vi.waitFor(() => expect(instances).toHaveLength(2));

    reload(manager, [srcA]);
    await expect(manager.ensureConnected("b")).rejects.toThrow("Source 'b' not found");
    release();
    await expect(connecting).rejects.toThrow("Source 'b' was replaced or removed by a configuration reload");

    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getSourceIds()).toEqual(["a"]);
    await manager.disconnect();
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
  });

  it("does not start a queued connect for a source that was replaced again while it waited", async () => {
    await start(manager, [srcA]);
    let closed!: () => void;
    instances[0].disconnect.mockReturnValue(new Promise<void>((resolve) => { closed = resolve; }));

    // Two edits in a row: the first replacement is still waiting for the old
    // connection to close when the second replaces it.
    reload(manager, [{ ...srcA, dsn: "postgres://u:p@first/a" }]);
    reload(manager, [{ ...srcA, dsn: "postgres://u:p@second/a" }]);
    closed();
    await manager.ensureConnected("a");

    expect(instances).toHaveLength(2);
    expect(instances[1].connect.mock.calls[0][0]).toContain("@second/");
    expect(manager.getConnector("a")).toBe(instances[1]);
    expect(errorSpy).not.toHaveBeenCalledWith(expect.stringContaining("failed to connect"));
  });
});

describe("ConnectorManager queue wait limit", () => {
  const srcA: SourceConfig = { id: "a", type: "postgres", dsn: "postgres://u:p@h/a" };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("opens the new connection after 30 s when the old one has not closed", async () => {
    const instances = stubConnectorRegistry("postgres");
    const manager = new ConnectorManager();
    await start(manager, [srcA]);
    instances[0].disconnect.mockReturnValue(new Promise<void>(() => {}));

    reload(manager, [{ ...srcA, dsn: "postgres://u:p@new/a" }]);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(instances).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(instances).toHaveLength(2);
    expect(manager.getConnector("a")).toBe(instances[1]);
  });
});

// A driver times the part of connecting it knows about, and most stop once the
// login is done. A tool call waits for its source's connect, so one that never
// ended held every call on that source.
describe("ConnectorManager connect time limit", () => {
  const lazy = (overrides: Partial<SourceConfig> = {}): SourceConfig => ({
    id: "a",
    type: "postgres",
    dsn: "postgres://u:p@h/a",
    lazy: true,
    ...overrides,
  });
  const never = (): Promise<void> => new Promise<void>(() => {});
  let errorSpy: MockInstance;

  /** A manager serving one lazy source whose connects do what `connect` says, in order. */
  type Connect = (dsn: string, initScript: string | undefined, config: ConnectorConfig) => Promise<void>;
  async function managerWith(source: SourceConfig, connects: Connect[], id = "postgres") {
    const instances = stubConnectorRegistry(id);
    const prototype = ConnectorRegistry.getConnectorForDSN("x") as any;
    const originalClone = prototype.clone;
    prototype.clone = () => {
      const instance = originalClone();
      const connect = connects[instances.length - 1];
      if (connect) {
        instance.connect.mockImplementation(connect);
      }
      return instance;
    };
    const manager = new ConnectorManager();
    await start(manager, [source]);
    return { manager, instances };
  }

  const settled = (promise: Promise<void>): Promise<unknown> => promise.then(() => "connected", (error) => error);

  beforeEach(() => {
    vi.useFakeTimers();
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("gives up 2 s after connection_timeout, and closes the connector", async () => {
    const { manager, instances } = await managerWith(lazy({ connection_timeout: 5 }), [never]);

    const outcome = settled(manager.ensureConnected("a"));
    await vi.advanceTimersByTimeAsync(6_999);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    // ETIMEDOUT: a tool call reports it as a source that cannot be reached.
    expect(await outcome).toMatchObject({
      code: "ETIMEDOUT",
      message: "Did not finish connecting within 5 s (connection_timeout)",
    });
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(() => manager.getConnector("a")).toThrow();
    const lines = errorSpy.mock.calls.map((call) => String(call[0])).filter((line) => line.includes("failed to connect"));
    expect(lines).toEqual(["Source 'a' failed to connect: Did not finish connecting within 5 s (connection_timeout)"]);
  });

  // setTimeout takes a delay above 2^31-1 ms, or none at all, as 1 ms: a
  // limit past that must not be handed to it.
  it("limits a connect at the largest connection_timeout a timer holds", async () => {
    const { manager } = await managerWith(lazy({ connection_timeout: MAX_CONNECTION_TIMEOUT_SECONDS }), [never]);

    const outcome = settled(manager.ensureConnected("a"));
    let done = false;
    void outcome.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(MAX_CONNECTION_TIMEOUT_SECONDS * 1000 + 1_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });
  });

  it.each([
    ["one second more than a timer holds", MAX_CONNECTION_TIMEOUT_SECONDS + 1],
    ["the largest the drivers' own timers hold", 2_147_483],
    ["no limit at all", Infinity],
  ])("does not cut off a connect whose connection_timeout is %s", async (_name, seconds) => {
    const slow: Connect = () => new Promise((resolve) => setTimeout(resolve, 60_000));
    const { manager, instances } = await managerWith(lazy({ connection_timeout: seconds }), [slow]);

    const outcome = settled(manager.ensureConnected("a"));
    let done = false;
    void outcome.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toBe("connected");
    expect(instances[0].disconnect).not.toHaveBeenCalled();
  });

  it("gives a source without connection_timeout 30 s", async () => {
    const { manager } = await managerWith(lazy(), [never]);

    const outcome = settled(manager.ensureConnected("a"));
    await vi.advanceTimersByTimeAsync(31_999);
    let done = false;
    void outcome.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await outcome).toMatchObject({
      code: "ETIMEDOUT",
      message: "Did not finish connecting within 30 s (the default; set connection_timeout to change it)",
    });
  });

  // The driver's timer fires at connection_timeout and names what it waited for.
  it("lets the driver's own timeout answer first", async () => {
    const driverError = Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:5432"), { code: "ETIMEDOUT" });
    const { manager, instances } = await managerWith(lazy({ connection_timeout: 5 }), [
      () => new Promise<void>((_, reject) => setTimeout(() => reject(driverError), 5_000)),
    ]);

    const outcome = settled(manager.ensureConnected("a"));
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await outcome).toBe(driverError);
    // It failed by itself: the connector cleaned up after its own connect.
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("closes the connector again when the connect finishes after it was given up on", async () => {
    let finish: () => void = () => {};
    const { manager, instances } = await managerWith(lazy({ connection_timeout: 5 }), [
      () => new Promise<void>((resolve) => (finish = resolve)),
    ]);

    const outcome = settled(manager.ensureConnected("a"));
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);

    // What it opened in the end is closed, and the source does not get it.
    expect(instances[0].disconnect).toHaveBeenCalledTimes(2);
    expect(() => manager.getConnector("a")).toThrow();
  });

  it("handles the failure of a connect it gave up on, and a close that fails", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      let fail: (error: Error) => void = () => {};
      const { manager, instances } = await managerWith(lazy({ connection_timeout: 5 }), [
        () => new Promise<void>((_, reject) => (fail = reject)),
      ]);
      const outcome = settled(manager.ensureConnected("a"));
      await vi.advanceTimersByTimeAsync(0);
      instances[0].disconnect.mockRejectedValue(new Error("not connected"));
      await vi.advanceTimersByTimeAsync(7_000);
      expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });

      fail(new Error("socket hang up"));
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("does not wait for a close that never ends", async () => {
    const { manager, instances } = await managerWith(lazy({ connection_timeout: 5 }), [never, async () => {}]);

    const outcome = settled(manager.ensureConnected("a"));
    await vi.advanceTimersByTimeAsync(0);
    instances[0].disconnect.mockReturnValue(never());
    await vi.advanceTimersByTimeAsync(7_000);
    expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });

    // The next call connects afresh, on a new connector.
    await manager.ensureConnected("a");
    expect(instances).toHaveLength(2);
    expect(manager.getConnector("a")).toBe(instances[1]);
  });

  it("closes the SSH tunnel of a connect it gave up on", async () => {
    const { establishSpy, closeSpy } = stubSSHTunnel();
    const { manager } = await managerWith(sshSource({ id: "a", ...BASTION, lazy: true, connection_timeout: 5 }), [never]);

    const outcome = settled(manager.ensureConnected("a"));
    await vi.advanceTimersByTimeAsync(7_000);

    expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });
    expect(establishSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(tunnelsOf(manager)).toHaveLength(0);
  });

  it("leaves no timer behind when the connect succeeds", async () => {
    const { manager, instances } = await managerWith(lazy(), [async () => {}]);

    await manager.ensureConnected("a");

    expect(manager.getConnector("a")).toBe(instances[0]);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Oracle and ClickHouse run the script on the server, as the last step of
  // connect(), and say when it starts. It takes as long as its statements take.
  const SCRIPT_ENGINES: Array<[string, string]> = [
    ["oracle", "oracle://u:p@h:1521/svc"],
    ["clickhouse", "clickhouse://u:p@h:8123/db"],
  ];
  const withScript = (type: string, dsn: string): SourceConfig =>
    lazy({ type: type as SourceConfig["type"], dsn, connection_timeout: 5, init_script: "CREATE TABLE t AS SELECT 1" });

  it.each(SCRIPT_ENGINES)("does not limit an init_script once it has started (%s)", async (type, dsn) => {
    let finish: () => void = () => {};
    const { manager, instances } = await managerWith(
      withScript(type, dsn),
      [
        async (_dsn, _script, config) => {
          // Login and setup, inside the limit.
          await new Promise((resolve) => setTimeout(resolve, 6_000));
          config.onInitScriptStart?.();
          await new Promise<void>((resolve) => (finish = resolve));
        },
      ],
      type
    );

    const connecting = manager.ensureConnected("a");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    finish();
    await connecting;

    expect(manager.getConnector("a")).toBe(instances[0]);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
  });

  // The script lifts the limit only from where it starts. A server that goes
  // quiet during the login or the setup before it would hold every caller.
  it.each(SCRIPT_ENGINES)(
    "limits what comes before the init_script: the login and the setup (%s)",
    async (type, dsn) => {
      const { manager, instances } = await managerWith(withScript(type, dsn), [never], type);

      const outcome = settled(manager.ensureConnected("a"));
      await vi.advanceTimersByTimeAsync(6_999);
      expect(instances[0].disconnect).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });
      expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    }
  );

  it("reports an init_script that fails as it is, however late", async () => {
    const failure = new Error("ORA-00942: table or view does not exist");
    const { manager } = await managerWith(
      withScript(...SCRIPT_ENGINES[0]),
      [
        async (_dsn, _script, config) => {
          config.onInitScriptStart?.();
          await new Promise((resolve) => setTimeout(resolve, 60_000));
          throw failure;
        },
      ],
      "oracle"
    );

    const outcome = settled(manager.ensureConnected("a"));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await outcome).toBe(failure);
  });

  // The same engines without a script to run: an empty one runs nothing.
  it.each([
    ["oracle", "oracle://u:p@h:1521/svc", undefined],
    ["clickhouse", "clickhouse://u:p@h:8123/db", ""],
  ])("limits %s when there is no script to run", async (type, dsn, initScript) => {
    const { manager } = await managerWith(
      lazy({ type: type as SourceConfig["type"], dsn, connection_timeout: 5, init_script: initScript }),
      [never],
      type
    );

    const outcome = settled(manager.ensureConnected("a"));
    await vi.advanceTimersByTimeAsync(7_000);

    expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });
  });

  // These engines never run the script, so setting one must not lift the limit.
  it.each(["postgres", "mysql", "mariadb", "sqlserver"])(
    "limits a source with an init_script on an engine that ignores it (%s)",
    async (type) => {
      const { manager, instances } = await managerWith(
        lazy({ type: type as SourceConfig["type"], dsn: `${type}://u:p@h/a`, connection_timeout: 5, init_script: "SELECT 1" }),
        [never],
        type
      );

      const outcome = settled(manager.ensureConnected("a"));
      await vi.advanceTimersByTimeAsync(7_000);

      expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });
      expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    }
  );

  // No server to go quiet, and a database file can take long to open.
  it.each([
    ["sqlite", "sqlite:///tmp/a.db"],
    ["duckdb", "duckdb:///tmp/a.duckdb"],
  ])("does not limit an embedded engine (%s)", async (type, dsn) => {
    let finish: () => void = () => {};
    const { manager, instances } = await managerWith(
      lazy({ type: type as SourceConfig["type"], dsn }),
      [() => new Promise<void>((resolve) => (finish = resolve))],
      type
    );

    const connecting = manager.ensureConnected("a");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    finish();
    await connecting;

    expect(manager.getConnector("a")).toBe(instances[0]);
  });

  it("stops startup when an eager source runs out of time", async () => {
    const instances = stubConnectorRegistry("postgres");
    const prototype = ConnectorRegistry.getConnectorForDSN("x") as any;
    const originalClone = prototype.clone;
    prototype.clone = () => {
      const instance = originalClone();
      instance.connect.mockImplementation(never);
      return instance;
    };
    const manager = new ConnectorManager();

    const outcome = settled(start(manager, [lazy({ lazy: false, connection_timeout: 5 })]));
    await vi.advanceTimersByTimeAsync(7_000);

    expect(await outcome).toMatchObject({ code: "ETIMEDOUT" });
    expect(instances[0].disconnect).toHaveBeenCalled();
  });
});

describe("ConnectorManager IAM refresh racing with a reload", () => {
  /**
   * Connector stubs; the second one's connect() blocks until the test releases it.
   * The second one is the refresh's replacement, so this parks the refresh mid-flight.
   */
  function stubSlowReconnectRegistry() {
    const instances: Array<{ connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn>; release: () => void }> = [];
    const prototype = {
      id: "mysql",
      clone: () => {
        let release: () => void = () => {};
        const connect = instances.length === 1
          ? vi.fn().mockImplementation(() => new Promise<void>(resolve => { release = resolve; }))
          : vi.fn().mockResolvedValue(undefined);
        const instance = {
          id: "mysql",
          connect,
          disconnect: vi.fn().mockResolvedValue(undefined),
          release: () => release(),
        };
        instances.push(instance);
        return instance;
      },
    };
    vi.spyOn(ConnectorRegistry, "getConnectorForDSN").mockReturnValue(prototype as any);
    return instances;
  }

  // Never connected: it is there so that a configuration without the IAM source is not empty.
  const other: SourceConfig = { id: "other", type: "mysql", dsn: "mysql://u:p@h:3306/other", lazy: true };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.generateRdsAuthToken.mockResolvedValue("token");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not resurrect a source removed while its IAM refresh was in flight", async () => {
    const instances = stubSlowReconnectRegistry();
    const manager = new ConnectorManager();
    await start(manager, [makeIamSource(), other]);

    // Refresh fires and blocks inside the replacement connector's connect(), with the
    // old connector still serving.
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances).toHaveLength(2);
    expect(instances[1].connect).toHaveBeenCalledTimes(1);
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    expect(manager.getConnector("mysql_iam")).toBe(instances[0]);

    // Config reload drops the source while the refresh is parked.
    reload(manager, [other]);
    expect(manager.getSourceIds()).toEqual(["other"]);
    expect(() => manager.getConnector("mysql_iam")).toThrow();
    // The old pool's close is queued behind the refresh.
    expect(instances[0].disconnect).not.toHaveBeenCalled();
    instances[1].release();
    await vi.advanceTimersByTimeAsync(0);

    // The refresh closed the pool it had opened, and the old pool was closed after it.
    expect(instances).toHaveLength(2);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);

    // And no refresh timer was re-armed for the dead source.
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances).toHaveLength(2);
  });

  it("does not clobber a same-id replacement published while the old refresh was in flight", async () => {
    const instances = stubSlowReconnectRegistry();
    const manager = new ConnectorManager();
    await start(manager, [makeIamSource()]);

    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances[1].connect).toHaveBeenCalledTimes(1);

    const replacement = makeIamSource("mysql://dbuser:ignored@other.abc123.eu-west-1.rds.amazonaws.com:3306/mydb");
    reload(manager, [replacement]);
    // Queued behind the refresh and the close of the old pool.
    await vi.advanceTimersByTimeAsync(0);
    expect(instances).toHaveLength(2);
    instances[1].release();
    await vi.advanceTimersByTimeAsync(0);

    // instances[1] is the refresh's reconnect of the old config, closed by the refresh itself;
    // instances[2] is the replacement and is what the manager serves.
    expect(instances).toHaveLength(3);
    expect(instances[0].disconnect).toHaveBeenCalledTimes(1);
    expect(instances[1].disconnect).toHaveBeenCalledTimes(1);
    expect(manager.getConnector("mysql_iam")).toBe(instances[2]);
    expect(manager.getSourceConfig("mysql_iam")).toBe(replacement);
    expect(instances[2].connect.mock.calls[0][0]).toContain("other.abc123");

    // The next refresh tick belongs to the replacement, not the removed config.
    await vi.advanceTimersByTimeAsync(AWS_IAM_TOKEN_REFRESH_MS);
    expect(instances).toHaveLength(4);
    expect(instances[3].connect.mock.calls[0][0]).toContain("other.abc123");
  });
});
