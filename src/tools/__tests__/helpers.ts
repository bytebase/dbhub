import { expect, vi } from 'vitest';
import { buildAccessState } from '../../access/grants.js';
import type { Source } from '../../config/live.js';
import type { Connector, ConnectorType } from '../../connectors/interface.js';
import type { ToolRegistry } from '../registry.js';
import { needsPrincipal } from '../builtin-tools.js';
import type { SourceConfig, ToolConfig } from '../../types/config.js';
import type { ToolBinding, ToolResponse } from '../../utils/tool-handler-helpers.js';

/**
 * A connector whose required methods are bare vi.fn()s. The optional ones
 * (getHealthCheck, getTableRowCount, ...) stay absent unless passed in `extra`.
 */
export const createMockConnector = (
  id: ConnectorType = 'sqlite',
  sourceId: string = 'default',
  extra: Partial<Connector> = {}
): Connector => ({
  id,
  sourceId,
  connect: vi.fn(),
  disconnect: vi.fn(),
  getSchemas: vi.fn(),
  getTables: vi.fn(),
  getViews: vi.fn(),
  getTableSchema: vi.fn(),
  getTableIndexes: vi.fn(),
  getStoredProcedures: vi.fn(),
  getStoredProcedureDetail: vi.fn(),
  executeSQL: vi.fn(),
  ...extra,
});

/** The MCP error flag and the JSON envelope must agree for every tool. */
export function parseToolResponse(response: ToolResponse) {
  const payload = JSON.parse(response.content[0].text);
  expect(response.isError ?? false).toBe(!payload.success);
  return payload;
}

/**
 * What a handler is given when its definition is built: the tool, and its
 * source connected to `connector`. The two are made the whole of the live
 * configuration, so the handler's own check that they are live passes. The
 * source takes its id from the tool and its type from the connector unless
 * `source` says otherwise; `name` is the name the tool is exposed under.
 * `grantedTo` names principals the live configuration grants the tool to, for
 * a call made as one of them (see `asPrincipal`), and `claims` what each has.
 */
export function bindTool<T extends ToolConfig>(
  connector: Connector,
  tool: T,
  {
    name = tool.name,
    source = {},
    grantedTo = [],
    claims,
  }: {
    name?: string;
    source?: Partial<SourceConfig>;
    grantedTo?: string[];
    claims?: Record<string, string | number>;
  } = {}
) {
  const bound: Source = {
    dsn: source.dsn ?? `${connector.id}://localhost`,
    type: source.type ?? connector.id,
    config: { id: tool.source, type: connector.id, ...source },
    connection: { connector },
  };
  const tools = {
    getToolConfig: (sourceId: string, name: string) =>
      sourceId === bound.config.id && name === tool.name ? tool : undefined,
    getToolsNeedingPrincipal: () => [tool].filter(needsPrincipal),
  } as unknown as ToolRegistry;
  const access =
    grantedTo.length === 0
      ? undefined
      : buildAccessState(
          {
            principals: grantedTo.map((id) => ({ id, token: `${id}-token`, claims })),
            groups: [],
            iam: [{ source: bound.config.id, tools: [tool.name], members: grantedTo }],
          },
          tools,
          []
        );
  const current = { sources: new Map([[bound.config.id, bound]]), tools, access };
  const manager = { configIfLive: current, connect: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) };
  return { name, manager, source: bound, tool, readonly: tool.readonly === true } satisfies ToolBinding<T>;
}

/** What a handler is given for a call the HTTP middleware found to be a named principal's. */
export const asPrincipal = (id: string) => ({ http: { authInfo: { token: '', clientId: id, scopes: [] } } });
