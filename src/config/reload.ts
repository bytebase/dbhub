import type { ConnectorManager } from "../connectors/manager.js";
import { loadTomlConfig } from "./toml-loader.js";
import { describeAccess } from "../access/grants.js";

/**
 * Reload the TOML configuration file. Two outcomes: the file is live, or this
 * throws and nothing changed.
 *
 * Preparing is the only step that can fail. It builds everything the file
 * would serve, connecting to nothing, and reuses the live objects of the
 * sources and tools the file leaves alone. Publishing then swaps the whole
 * configuration in one synchronous step. Sources that are new or changed
 * connect afterwards, in the background.
 *
 * `operatorTokens` are the server's own (`--auth-token`), which a restart is
 * needed to change: a principal's token in the file must not be one of them.
 */
export function reloadConfig(connectorManager: ConnectorManager, operatorTokens: string[] = []): void {
  const file = loadTomlConfig();
  if (!file) {
    throw new Error("the TOML configuration file could not be found");
  }
  connectorManager.reload({ ...file, operatorTokens });

  // Publishing reports the sources it replaced. An edit to the access
  // sections alone replaces none, so this is what shows that it took effect.
  const { access } = connectorManager.config;
  for (const line of access ? describeAccess(access) : []) {
    console.error(line);
  }
}
