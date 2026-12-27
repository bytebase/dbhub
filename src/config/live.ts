import type { Connector } from "../connectors/interface.js";
import type { ToolRegistry } from "../tools/registry.js";
import type { SourceConfig, ToolConfig } from "../types/config.js";
import type { SSHTunnel } from "../utils/ssh-tunnel.js";
import { isGranted, type AccessState } from "../access/grants.js";

/**
 * Everything held for one source. An object is the unit: a reload that
 * changes a source's settings gives it a new object, so work that started on
 * the old one can tell by identity that its source was replaced, and cannot
 * disturb the one that is live.
 */
export interface Source {
  config: SourceConfig;
  /** Present while the source is connected. */
  connection?: { connector: Connector; tunnel?: SSHTunnel };
  /** The connect under way, if any, shared by every caller waiting on it. */
  connecting?: Promise<void>;
  /** The next AWS IAM token refresh (MySQL and MariaDB). */
  refreshTimer?: NodeJS.Timeout;
}

/** One configuration: what the server serves is all of it or none of it. */
export interface Config {
  /** In file order; the first is the default. */
  sources: Map<string, Source>;
  /** The tools of every source, and the definitions they are registered with. */
  tools: ToolRegistry;
  /**
   * Which HTTP principal may call which tool. Absent until a configuration
   * has a principal. From then on every configuration has it, with nobody in
   * it once the file has no principal left (see prepareConfig), so removing
   * the last principal cannot turn HTTP authentication off.
   */
  access?: AccessState;
}

let live: Config | undefined;
let afterPublish: (() => void) | undefined;

/** The configuration being served. Throws before the first one is published. */
export function getLiveConfig(): Config {
  if (!live) {
    throw new Error("No configuration is live yet");
  }
  return live;
}

/** The configuration being served, or undefined before the first is published. */
export function findLiveConfig(): Config | undefined {
  return live;
}

/**
 * Make a configuration the live one. Only the connector manager calls this,
 * as the first step of publishing: it also has connections to detach.
 */
export function setLiveConfig(config: Config | undefined): void {
  live = config;
}

/** True while `source` is the object the live configuration holds under its id. */
export function isLiveSource(source: Source): boolean {
  return live?.sources.get(source.config.id) === source;
}

/**
 * True while both the source and the tool are the objects the live
 * configuration holds: neither was removed or edited since they were bound.
 */
export function isLiveTool(source: Source, tool: ToolConfig): boolean {
  return isLiveSource(source) && live!.tools.getEnabledToolConfigs(source.config.id).includes(tool);
}

/**
 * True while the live configuration grants `principal` the tool, by the name
 * it is configured under. A reload that revokes the grant, or removes the
 * principal, makes this false from the moment it is published.
 */
export function isLiveGrant(principal: string, source: Source, tool: ToolConfig): boolean {
  return isGranted(live?.access, principal, source.config.id, tool.name);
}

/**
 * Run `hook` each time a configuration has been published, after the old
 * connections are detached. The stdio server registers one to replace its
 * tools; HTTP builds a server per request and needs none.
 */
export function setPublishHook(hook: (() => void) | undefined): void {
  afterPublish = hook;
}

/** Called by the connector manager while publishing. Never throws. */
export function runPublishHook(): void {
  try {
    afterPublish?.();
  } catch (error) {
    console.error("Error refreshing the registered tools after a configuration change:", error);
  }
}
