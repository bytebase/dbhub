/**
 * Test fixture utilities for TOML configuration files
 *
 * This module provides helper functions to work with TOML test fixtures,
 * making it easy to reference and load test configurations in integration tests.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { loadTomlConfig } from '../config/toml-loader.js';
import { getLiveConfig, type Config } from '../config/live.js';
import { prepareConfig } from '../config/prepare.js';
import { ConnectorManager } from '../connectors/manager.js';
import type { SourceConfig, TomlConfig } from '../types/config.js';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * Get the absolute path to a TOML fixture file
 *
 * @param fixtureName - Name of the fixture file (with or without .toml extension)
 * @returns Absolute path to the fixture file
 *
 * @example
 * ```ts
 * const configPath = fixtureTomlPath('multi-sqlite');
 * // Returns: /absolute/path/to/src/__fixtures__/toml/multi-sqlite.toml
 * ```
 */
export function fixtureTomlPath(fixtureName: string): string {
  const name = fixtureName.endsWith('.toml') ? fixtureName : `${fixtureName}.toml`;
  return path.join(__dirname, 'toml', name);
}

/**
 * Load a TOML fixture and return its parsed configuration
 *
 * @param fixtureName - Name of the fixture file (without .toml extension)
 * @returns Object containing sources array and optional tools array
 * @throws Error if fixture file doesn't exist or is invalid
 *
 * @example
 * ```ts
 * const { sources, tools } = loadFixtureConfig('multi-sqlite');
 * // Returns: { sources: [...], tools: [...] }
 * ```
 */
export function loadFixtureConfig(fixtureName: string): { sources: SourceConfig[]; tools?: any[] } {
  const fixturePath = fixtureTomlPath(fixtureName);

  if (!fs.existsSync(fixturePath)) {
    throw new Error(`Fixture file not found: ${fixturePath}`);
  }

  // Temporarily set --config flag to point to fixture
  const originalArgv = process.argv;
  try {
    process.argv = ['node', 'test', '--config', fixturePath];
    const config = loadTomlConfig();

    if (!config || !config.sources) {
      throw new Error(`Failed to load fixture: ${fixtureName}`);
    }

    return {
      sources: config.sources,
      tools: config.tools,
    };
  } finally {
    process.argv = originalArgv;
  }
}

/**
 * Create and connect a ConnectorManager with sources from a TOML fixture
 *
 * This is a convenience function that combines loading a fixture config
 * and initializing a ConnectorManager with those sources.
 *
 * @param fixtureName - Name of the fixture file (without .toml extension)
 * @returns Promise resolving to a connected ConnectorManager instance
 * @throws Error if fixture loading or connection fails
 *
 * @example
 * ```ts
 * const manager = await setupManagerWithFixture('multi-sqlite');
 * const connector = manager.getConnector('database_a');
 * await connector.executeSQL('SELECT * FROM users', {});
 *
 * // Don't forget to cleanup
 * await manager.disconnect();
 * ```
 */
export async function setupManagerWithFixture(fixtureName: string): Promise<ConnectorManager> {
  const { sources, tools } = loadFixtureConfig(fixtureName);
  const manager = new ConnectorManager();
  await startConfig(manager, { sources, tools });
  return manager;
}

/**
 * Prepare a configuration and make it the live one, as startup does: its
 * sources that are not `lazy` are connected when this resolves.
 *
 * @returns The configuration that is now live
 */
export async function startConfig(manager: ConnectorManager, config: TomlConfig): Promise<Config> {
  const prepared = prepareConfig(config);
  await manager.start(prepared);
  return prepared;
}

/**
 * Reload to `config`, as an edit of the configuration file does: prepare it
 * against the live configuration, then publish it. Sources that are new or
 * changed connect in the background.
 *
 * @returns The configuration that is now live
 */
export function reloadConfigTo(manager: ConnectorManager, config: TomlConfig): Config {
  const prepared = prepareConfig(config, getLiveConfig());
  manager.publishConfig(prepared);
  return prepared;
}

/**
 * The handler the live configuration registers for a built-in or custom tool
 * of a source, found by the tool's configured name (`execute_sql`, not
 * `execute_sql_prod`).
 */
export function liveToolHandler(sourceId: string, toolName: string): (args: any, extra: any) => Promise<any> {
  const definition = getLiveConfig().tools.definitions.find(
    (candidate) => candidate.sourceId === sourceId && candidate.tool.name === toolName
  );
  if (!definition) {
    throw new Error(`Source '${sourceId}' has no tool '${toolName}' in the live configuration`);
  }
  return definition.handler;
}

/**
 * Available TOML test fixtures
 */
export const FIXTURES = {
  MULTI_SQLITE: 'multi-sqlite',
  READONLY_MAXROWS: 'readonly-maxrows',
  TUNNELED_CREDENTIALS: 'tunneled-credentials',
} as const;
