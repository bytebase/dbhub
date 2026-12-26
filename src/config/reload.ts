import type { ConnectorManager } from "../connectors/manager.js";
import { getLiveConfig } from "./live.js";
import { prepareConfig } from "./prepare.js";
import { loadTomlConfig } from "./toml-loader.js";

/**
 * Reload the TOML configuration file. Two outcomes: the file is live, or this
 * throws and nothing changed.
 *
 * Preparing is the only step that can fail. It builds everything the file
 * would serve, connecting to nothing, and reuses the live objects of the
 * sources and tools the file leaves alone. Publishing then swaps the whole
 * configuration in one synchronous step. Sources that are new or changed
 * connect afterwards, in the background.
 */
export function reloadConfig(connectorManager: ConnectorManager): void {
  const file = loadTomlConfig();
  if (!file) {
    throw new Error("the TOML configuration file could not be found");
  }
  connectorManager.publishConfig(prepareConfig({ sources: file.sources, tools: file.tools }, getLiveConfig()));
}
