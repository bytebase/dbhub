/**
 * Shared arrangement for the tool handler unit tests. Every file using it must
 * `vi.mock('../../connectors/manager.js')` itself (vi.mock is per test file).
 */
import { describe, it, expect, vi } from 'vitest';
import { buildAccessState } from '../../access/grants.js';
import { setLiveConfig, type Source } from '../../config/live.js';
import { requestStore } from '../../requests/index.js';
import type { Connector, ConnectorType } from '../../connectors/interface.js';
import type { ToolRegistry } from '../registry.js';
import type { SourceConfig, ToolConfig } from '../../types/config.js';
import type { ToolBinding } from '../../utils/tool-handler-helpers.js';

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
  name: 'Mock Connector',
  getId: () => sourceId,
  dsnParser: {} as any,
  connect: vi.fn(),
  disconnect: vi.fn(),
  clone: vi.fn(),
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

/** The JSON envelope a tool handler returned */
export const parseToolResponse = (response: any) => JSON.parse(response.content[0].text);

/**
 * What a handler is given when its definition is built: the tool, and its
 * source connected to `connector`. The two are made the whole of the live
 * configuration, so the handler's own check that they are live passes. The
 * source takes its id from the tool and its type from the connector unless
 * `source` says otherwise; `name` is the name the tool is exposed under.
 * `grantedTo` names principals the live configuration grants the tool to, for
 * a call made as one of them (see `asPrincipal`).
 */
export function bindTool<T extends ToolConfig>(
  connector: Connector,
  tool: T,
  { name = tool.name, source = {}, grantedTo = [] }: { name?: string; source?: Partial<SourceConfig>; grantedTo?: string[] } = {}
): ToolBinding<T> {
  const bound: Source = {
    config: { id: tool.source, type: connector.id, ...source },
    connection: { connector },
  };
  const tools = {
    getEnabledToolConfigs: (sourceId: string) => (sourceId === bound.config.id ? [tool] : []),
  } as unknown as ToolRegistry;
  const access =
    grantedTo.length === 0
      ? undefined
      : buildAccessState(
          {
            principals: grantedTo.map((id) => ({ id, token: `${id}-token` })),
            groups: [],
            iam: [{ source: bound.config.id, tools: [tool.name], members: grantedTo }],
          },
          tools,
          []
        );
  setLiveConfig({ sources: new Map([[bound.config.id, bound]]), tools, access });
  return { name, source: bound, tool };
}

/** What a handler is given for a call the HTTP middleware found to be a named principal's. */
export const asPrincipal = (id: string) => ({ http: { authInfo: { token: '', clientId: id, scopes: [] } } });

/**
 * Registers the request-tracking test of a built-in tool: the trace must
 * carry the name the tool is exposed under, which its definition gives the
 * handler (a bare name for a single source, a suffixed one otherwise).
 *
 * @param callTool arranges a successful call to a handler bound under `name`
 */
export function describeRequestTracking(
  baseName: string,
  callTool: (name: string) => Promise<unknown>
): void {
  describe('request tracking', () => {
    it.each([baseName, `${baseName}_prod_pg`])('tracks the tool as %s when it is exposed under that name', async (name) => {
      const addSpy = vi.spyOn(requestStore, 'add').mockClear();

      await callTool(name);

      expect(addSpy).toHaveBeenCalledWith(expect.objectContaining({ toolName: name }));
    });
  });
}
