import type { SSHConfig } from "../types/config.js";
import { getDefaultSSHConfigPath, looksLikeSSHAlias, parseSSHConfig } from "../utils/ssh-config-parser.js";

/** Merge a Host stanza with explicit CLI, environment or source settings. */
export function resolveSSHHost(host: string, settings: SSHConfig, sourceId?: string) {
  let alias = null;
  if (looksLikeSSHAlias(host)) {
    const path = getDefaultSSHConfigPath();
    console.error(`  Resolving SSH config for host '${host}' from: ${path}`);
    alias = parseSSHConfig(host, path);
  }

  const username = settings.ssh_user || alias?.username;
  const key = settings.ssh_key || alias?.privateKey;
  if (!username) {
    throw new Error(sourceId === undefined
      ? "SSH tunnel configuration requires at least --ssh-host and --ssh-user"
      : `Source '${sourceId}': SSH tunnel requires ssh_user (or a matching Host entry in ~/.ssh/config with User)`);
  }
  if (!settings.ssh_password && !key && !settings.ssh_agent && !process.env.SSH_AUTH_SOCK) {
    throw new Error(sourceId === undefined
      ? "SSH tunnel configuration requires either --ssh-password or --ssh-key (or an SSH agent via --ssh-agent or SSH_AUTH_SOCK) for authentication"
      : `Source '${sourceId}': SSH tunnel requires either ssh_password or ssh_key (or a matching Host entry in ~/.ssh/config with IdentityFile, or an SSH agent via ssh_agent or SSH_AUTH_SOCK)`);
  }

  return {
    ssh_host: alias?.host || host,
    ssh_port: settings.ssh_port ?? alias?.port,
    ssh_user: username,
    ssh_key: key,
    // A key resolved earlier from a CLI alias must keep its origin.
    ssh_key_discovered: settings.ssh_key ? settings.ssh_key_discovered : alias?.privateKeyDiscovered,
    ssh_proxy_jump: settings.ssh_proxy_jump || alias?.proxyJump,
  };
}
