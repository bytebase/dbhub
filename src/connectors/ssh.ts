import { resolveSSHHost } from "../config/ssh.js";
import type { SourceConfig } from "../types/config.js";
import type { SSHTunnelConfig } from "../types/ssh.js";
import { TUNNEL_ERROR_MARKER } from "../utils/error-classifier.js";
import { SafeURL, decodedQuery } from "../utils/safe-url.js";
import { getDefaultSSHConfigPath, resolveJumpHosts } from "../utils/ssh-config-parser.js";
import { parseHostKeyFingerprints } from "../utils/ssh-host-key.js";
import { SSHTunnel } from "../utils/ssh-tunnel.js";
import { DATABASES, connectorTypeForDSN, getDefaultPortForType } from "./databases.js";

/** Resolve the database endpoint before replacing it with the local listener. */
function tunnelTarget(id: string, dsn: string) {
  const type = connectorTypeForDSN(dsn);
  if (type === "duckdb" || type === "mongodb" || type === "redis") {
    const hint = type === "duckdb"
      ? "Remove the SSH settings; reach a remote DuckDB target directly by its scheme."
      : `Remove the SSH settings and connect to the ${type === "redis" ? "server" : "deployment"} directly.`;
    throw new Error(`Source '${id}': SSH tunnels are not supported for ${DATABASES[type].name} sources. ${hint}`);
  }

  // SafeURL accepts the same raw password characters as the direct connection.
  const url = new SafeURL(dsn);
  const sslmode = type === "clickhouse" ? decodedQuery(dsn).getAll("sslmode").at(-1) : undefined;
  const targetPort = parseInt(url.port, 10) || (type && getDefaultPortForType(type, sslmode)) || 0;
  return { targetHost: url.hostname, targetPort };
}

/** Explicit source fields take precedence over the bastion's ~/.ssh/config entry. */
export async function openSourceTunnel(source: SourceConfig, dsn: string) {
  const { id, ssh_host } = source;
  if (!ssh_host) return;

  const target = tunnelTarget(id, dsn);
  const login = resolveSSHHost(ssh_host, source, id);
  const config: SSHTunnelConfig = {
    host: login.ssh_host,
    port: login.ssh_port || 22,
    username: login.ssh_user,
    password: source.ssh_password,
    privateKey: login.ssh_key,
    privateKeyDiscovered: login.ssh_key_discovered,
    passphrase: source.ssh_passphrase,
    agent: source.ssh_agent,
    proxyJump: login.ssh_proxy_jump,
    keepaliveInterval: source.ssh_keepalive_interval,
    keepaliveCountMax: source.ssh_keepalive_count_max,
    hostKeyFingerprints: parseHostKeyFingerprints(source.ssh_host_key_fingerprint),
  };
  const tunnel = new SSHTunnel();
  try {
    if (config.proxyJump) config.resolvedJumpHosts = resolveJumpHosts(config.proxyJump, getDefaultSSHConfigPath());
    const { localPort } = await tunnel.establish(config, target);
    return { tunnel, localPort };
  } catch (error) {
    // Classify jump-host resolution failures just like tunnel failures.
    if (error && typeof error === "object") Object.assign(error, { [TUNNEL_ERROR_MARKER]: true });
    throw error;
  }
}

export async function closeSourceTunnel(id: string, tunnel: SSHTunnel): Promise<void> {
  try {
    await tunnel.close();
  } catch (error) {
    console.error(`Error closing SSH tunnel for source '${id}':`, error);
  }
}
