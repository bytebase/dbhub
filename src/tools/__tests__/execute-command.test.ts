import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createExecuteCommandToolHandler } from '../execute-command.js';
import { ConnectorManager } from '../../connectors/manager.js';
import { getToolRegistry } from '../registry.js';
import { requestStore } from '../../requests/index.js';
import type { CommandConnector } from '../../connectors/interface.js';
import { createMockConnector, describeRequestTracking, parseToolResponse } from './helpers.js';

vi.mock('../../connectors/manager.js');
vi.mock('../registry.js');

describe('execute-command tool', () => {
  let executeCommand: ReturnType<typeof vi.fn>;

  const run = async (command: Record<string, unknown>, sourceId = 'orders') =>
    parseToolResponse(await createExecuteCommandToolHandler(sourceId)({ command }, null));

  beforeEach(() => {
    requestStore.clear();
    executeCommand = vi.fn().mockResolvedValue({ rows: [{ n: 1 }], rowCount: 1 });
    const connector = createMockConnector('mongodb', 'orders', { executeCommand } as Partial<CommandConnector>);
    vi.mocked(ConnectorManager.getAvailableSourceIds).mockReturnValue(['orders']);
    vi.mocked(ConnectorManager.getCurrentConnector).mockReturnValue(connector);
    vi.mocked(ConnectorManager.getSourceConfig).mockReturnValue({ id: 'orders', type: 'mongodb', database: 'shop' });
    vi.mocked(getToolRegistry).mockReturnValue({
      getBuiltinToolConfig: vi.fn().mockReturnValue({}),
    } as any);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns a flat payload', async () => {
    const result = await run({ count: 'orders' });
    expect(result.data).toEqual({ rows: [{ n: 1 }], count: 1, source_id: 'orders' });
    expect(executeCommand).toHaveBeenCalledWith({ count: 'orders' }, { maxRows: undefined, database: undefined });
  });

  it('refuses the tool on a SQL source', async () => {
    vi.mocked(ConnectorManager.getCurrentConnector).mockReturnValue(createMockConnector('postgres', 'orders'));
    expect(await run({ find: 'orders' })).toMatchObject({ success: false, code: 'UNSUPPORTED' });
  });

  // A stdio server keeps the handler across a config reload that turns the
  // source into a SQL one.
  it('refuses a source configured as SQL without connecting to it', async () => {
    vi.mocked(ConnectorManager.getSourceConfig).mockReturnValue({ id: 'orders', type: 'sqlite' });

    const result = await run({});
    expect(result).toMatchObject({ success: false, code: 'UNSUPPORTED' });
    expect(result.error).toContain("Source 'orders' is sqlite");
    expect(ConnectorManager.getCurrentConnector).not.toHaveBeenCalled();
  });

  describe('request trace on failure', () => {
    const SENTINEL = 'sentinel-card-4111';
    const insert = { insert: 'orders', documents: [{ card: SENTINEL }] };

    // MongoDB puts the rejected command in an authorization error's message.
    const unauthorized = () =>
      Object.assign(
        new Error(`not authorized on shop to execute command { insert: "orders", documents: [ { card: "${SENTINEL}" } ] }`),
        { name: 'MongoServerError', code: 13, codeName: 'Unauthorized' }
      );

    it('keeps the command out of the entry for an authorization failure, which is classified before the tool shapes it', async () => {
      executeCommand.mockRejectedValue(unauthorized());

      const result = await run(insert);
      expect(result).toMatchObject({ success: false, code: 'AUTH_FAILED' });
      expect(JSON.stringify(result)).not.toContain(SENTINEL);

      const [entry] = requestStore.getAll('orders');
      expect(entry).toMatchObject({ sql: 'insert shop.orders', success: false, error: 'Unauthorized (code 13)' });
      expect(JSON.stringify(entry)).not.toContain(SENTINEL);
    });

    it('keeps the server message out of the entry for a network failure and an ordinary command error', async () => {
      executeCommand.mockRejectedValueOnce(
        Object.assign(new Error(`connection closed while sending ${SENTINEL}`), { name: 'MongoNetworkError' })
      );
      expect(await run(insert)).toMatchObject({ success: false, code: 'SOURCE_UNREACHABLE' });

      executeCommand.mockRejectedValueOnce(
        Object.assign(new Error(`E11000 duplicate key error dup key: { card: "${SENTINEL}" }`), {
          name: 'MongoServerError',
          code: 11000,
          codeName: 'DuplicateKey',
        })
      );
      const duplicate = await run(insert);
      // The caller still gets the diagnostic
      expect(duplicate).toMatchObject({ success: false, code: 'EXECUTION_ERROR' });
      expect(duplicate.error).toContain(SENTINEL);

      const entries = requestStore.getAll('orders');
      expect(entries.map((entry) => entry.error).sort()).toEqual(['DuplicateKey (code 11000)', 'MongoNetworkError']);
      expect(JSON.stringify(entries)).not.toContain(SENTINEL);
    });
  });

  describeRequestTracking('execute_command', (sourceId) => run({ count: 'orders' }, sourceId));
});
