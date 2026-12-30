import type { Connector, ConnectorType } from "../connectors/interface.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { SourceConfig } from "../types/config.js";
import type { SSHTunnel } from "../utils/ssh-tunnel.js";
import type { AccessState } from "../access/grants.js";

export interface Connection {
  connector: Connector;
  tunnel?: SSHTunnel;
}

/**
 * Everything held for one source. An object is the unit: a reload that
 * changes a source's settings gives it a new object, so work that started on
 * the old one can tell by identity that its source was replaced, and cannot
 * disturb the one that is live.
 */
export interface Source {
  readonly config: Readonly<SourceConfig>;
  /** Validated base DSN before per-connection IAM signing and SSH forwarding. */
  readonly dsn: string;
  /** The registry can infer the type even when a lazy source has an unparseable host. */
  readonly type: ConnectorType;
  /** Present while the source is connected. */
  connection?: Connection;
  /** The connect under way, if any, shared by every caller waiting on it. */
  connecting?: Promise<void>;
  /** Share concurrent signing requests only within this live source. */
  pendingIamToken?: Promise<string>;
  /** The next AWS IAM token refresh (MySQL and MariaDB). */
  refreshTimer?: NodeJS.Timeout;
}

/** One configuration: what the server serves is all of it or none of it. */
export interface Config {
  /** In file order; the first is the default. */
  readonly sources: ReadonlyMap<string, Source>;
  /** The tools of every source, and the definitions they are registered with. */
  readonly tools: ToolRegistry;
  /**
   * Which HTTP principal may call which tool. Absent until a configuration
   * has a principal. From then on every configuration has it, with nobody in
   * it once the file has no principal left (see prepareConfig), so removing
   * the last principal cannot turn HTTP authentication off.
   */
  readonly access?: AccessState;
}
