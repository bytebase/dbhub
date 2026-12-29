import type { SourceConfig } from "../types/config.js";
import type { SSHTunnelConfig } from "../types/ssh.js";
import { TUNNEL_ERROR_MARKER } from "../utils/error-classifier.js";
import { SafeURL, rawQueryParamValues } from "../utils/safe-url.js";
import { getDefaultSSHConfigPath, looksLikeSSHAlias, parseSSHConfig, resolveJumpHosts } from "../utils/ssh-config-parser.js";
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
  const sslmode = type === "clickhouse" ? rawQueryParamValues(dsn, "sslmode").at(-1) : undefined;
  const targetPort = parseInt(url.port, 10) || (type && getDefaultPortForType(type, sslmode)) || 0;
  return { targetHost: url.hostname, targetPort };
}

/** Explicit source fields take precedence over the bastion's ~/.ssh/config entry. */
export async function openSourceTunnel(source: SourceConfig, dsn: string) {
  const { id, ssh_host } = source;
  if (!ssh_host) return;

  const target = tunnelTarget(id, dsn);
  const path = getDefaultSSHConfigPath();
  let alias: SSHTunnelConfig | null = null;
  if (looksLikeSSHAlias(ssh_host)) {
    console.error(`  Resolving SSH config for host '${ssh_host}' from: ${path}`);
    alias = parseSSHConfig(ssh_host, path);
  }

  const username = source.ssh_user || alias?.username;
  if (!username) {
    throw new Error(
      `Source '${id}': SSH tunnel requires ssh_user (or a matching Host entry in ~/.ssh/config with User)`
    );
  }

  const config: SSHTunnelConfig = {
    host: alias?.host || ssh_host,
    port: source.ssh_port || alias?.port || 22,
    username,
    password: source.ssh_password,
    privateKey: source.ssh_key || alias?.privateKey,
    privateKeyDiscovered: source.ssh_key ? source.ssh_key_discovered : alias?.privateKeyDiscovered,
    passphrase: source.ssh_passphrase,
    agent: source.ssh_agent,
    proxyJump: source.ssh_proxy_jump || alias?.proxyJump,
    keepaliveInterval: source.ssh_keepalive_interval,
    keepaliveCountMax: source.ssh_keepalive_count_max,
    hostKeyFingerprints: source.ssh_host_key_fingerprint === undefined
      ? undefined
      : parseHostKeyFingerprints(source.ssh_host_key_fingerprint),
  };
  if (!config.password && !config.privateKey && !config.agent && !process.env.SSH_AUTH_SOCK) {
    throw new Error(
      `Source '${id}': SSH tunnel requires either ssh_password or ssh_key (or a matching Host entry in ~/.ssh/config with IdentityFile, or an SSH agent via ssh_agent or SSH_AUTH_SOCK)`
    );
  }

  const tunnel = new SSHTunnel();
  try {
    if (config.proxyJump) config.resolvedJumpHosts = resolveJumpHosts(config.proxyJump, path);
    const { localPort } = await tunnel.establish(config, target);
    console.error(`  SSH tunnel established through localhost:${localPort}`);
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
