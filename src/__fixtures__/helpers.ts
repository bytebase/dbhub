/**
 * Test fixture utilities for TOML configuration files
 *
 * This module provides helper functions to work with TOML test fixtures,
 * making it easy to reference and load test configurations in integration tests.
 */

import path from 'path';
import { fileURLToPath } from 'url';
import { parseTomlConfig } from '../config/toml-loader.js';
import { ConnectorManager } from '../connectors/manager.js';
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

/** Resolve relative database paths against the fixture, as --config would. */
export function loadFixtureConfig(fixtureName: string) {
  const fixturePath = fixtureTomlPath(fixtureName);
  const { sources, tools } = parseTomlConfig(fs.readFileSync(fixturePath, 'utf8'), fixturePath);
  return { sources, tools };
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
  await manager.start({ sources, tools });
  return manager;
}

/**
 * The handler the live configuration registers for a built-in or custom tool
 * of a source, found by the tool's configured name (`execute_sql`, not
 * `execute_sql_prod`).
 */
export function liveToolHandler(
  manager: ConnectorManager,
  sourceId: string,
  toolName: string
): (args: any, extra: any) => Promise<any> {
  const definition = manager.config.tools.definitions.find(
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
