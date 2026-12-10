/**
 * SSH Tunnel Configuration Types
 */

export interface SSHTunnelConfig {
  /** SSH server hostname */
  host: string;

  /** SSH server port (default: 22) */
  port?: number;

  /** SSH username */
  username: string;

  /** SSH password (for password authentication) */
  password?: string;

  /** Path to SSH private key file */
  privateKey?: string;

  /** Passphrase for SSH private key */
  passphrase?: string;

  /**
   * True when `privateKey` was picked up from `~/.ssh/config` (an `IdentityFile` or a
   * default key) rather than given to DBHub explicitly. Such a key is skipped, like
   * `ssh` does, when it cannot be used and another auth method is available.
   */
  privateKeyDiscovered?: boolean;

  /** Path to an SSH agent socket (default: the SSH_AUTH_SOCK environment variable) */
  agent?: string;

  /**
   * ProxyJump configuration for multi-hop SSH connections.
   * Accepts a comma-separated string of hosts (e.g., "jump1.example.com,jump2.example.com"),
   * which is parsed internally into an array of JumpHost objects.
   * Each host can include optional user and port: "user@host:port"
   */
  proxyJump?: string;

  /** Interval in seconds between keepalive packets sent to the SSH server (default: 0 = disabled) */
  keepaliveInterval?: number;

  /** Maximum number of missed keepalive responses before disconnecting (default: 3) */
  keepaliveCountMax?: number;

  /**
   * Expected SHA256 fingerprints (as printed by `ssh-keygen -lf`) of the target SSH
   * host's key. When set, the connection is refused unless the server presents a key
   * matching one of them. Jump hosts are not checked.
   */
  hostKeyFingerprints?: string[];

  /**
   * Fully-resolved jump-host chain (in connection order), produced by
   * `resolveJumpHosts` from `proxyJump` + `~/.ssh/config`. When present, the tunnel
   * uses these (with their per-hop credentials) instead of re-parsing `proxyJump`
   * as literal hosts.
   */
  resolvedJumpHosts?: JumpHost[];
}

/**
 * Parsed jump host information
 */
export interface JumpHost {
  /** Jump host hostname */
  host: string;

  /** Jump host port (default: 22) */
  port: number;

  /** Jump host username (inherited from target if not specified) */
  username?: string;

  /** Jump host private key path/content, resolved from its own `~/.ssh/config` entry */
  privateKey?: string;

  /** Passphrase for the jump host's private key */
  passphrase?: string;
}

export interface SSHTunnelOptions {
  /** Target database host (as seen from SSH server) */
  targetHost: string;
  
  /** Target database port */
  targetPort: number;
  
  /** Local port to bind the tunnel (0 for dynamic allocation) */
  localPort?: number;
}

export interface SSHTunnelInfo {
  /** Local port where the tunnel is listening */
  localPort: number;
  
  /** Original target host */
  targetHost: string;
  
  /** Original target port */
  targetPort: number;
}