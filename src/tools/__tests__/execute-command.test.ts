import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createExecuteCommandToolHandler } from '../execute-command.js';
import { requestStore } from '../../requests/index.js';
import type { CommandConnector, Connector } from '../../connectors/interface.js';
import type { SourceConfig } from '../../types/config.js';
import { bindTool, createMockConnector, describeRequestTracking, parseToolResponse } from './helpers.js';

describe('execute-command tool', () => {
  let executeCommand: ReturnType<typeof vi.fn>;
  let connector: Connector;

  // Run a command through a handler bound to `connector` on the `orders` source
  const run = async (
    command: Record<string, unknown>,
    { name, source }: { name?: string; source?: Partial<SourceConfig> } = {}
  ) => {
    const binding = bindTool(
      connector,
      { name: 'execute_command', source: 'orders' },
      { name, source: { type: 'mongodb', database: 'shop', ...source } }
    );
    return parseToolResponse(await createExecuteCommandToolHandler(binding)({ command }, null));
  };

  beforeEach(() => {
    requestStore.clear();
    executeCommand = vi.fn().mockResolvedValue({ rows: [{ n: 1 }], rowCount: 1 });
    connector = createMockConnector('mongodb', 'orders', { executeCommand } as Partial<CommandConnector>);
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
    connector = createMockConnector('postgres', 'orders');
    expect(await run({ find: 'orders' })).toMatchObject({ success: false, code: 'UNSUPPORTED' });
  });

  // The loader keeps the tool off SQL sources; the handler does not rely on it.
  it('refuses a source configured as SQL without connecting to it', async () => {
    const binding = bindTool(connector, { name: 'execute_command', source: 'orders' }, { source: { type: 'sqlite' } });
    const result = parseToolResponse(await createExecuteCommandToolHandler(binding)({ command: {} }, null));
    expect(result).toMatchObject({ success: false, code: 'UNSUPPORTED' });
    expect(result.error).toContain("Source 'orders' is sqlite");
    expect(binding.manager.connect).not.toHaveBeenCalled();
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

  describeRequestTracking('execute_command', (name) => run({ count: 'orders' }, { name }));
});
