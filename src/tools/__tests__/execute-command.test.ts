import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommandInputError, type CommandConnector, type ConnectorType } from '../../connectors/interface.js';
import { requestStore } from '../../requests/index.js';
import type { BuiltinToolConfig } from '../../types/config.js';
import type { Command } from '../command-engines.js';
import { createExecuteCommandToolHandler } from '../execute-command.js';
import { bindTool, createMockConnector, describeRequestTracking, parseToolResponse } from './helpers.js';

function setup(
  type: ConnectorType,
  settings: Partial<BuiltinToolConfig> = {},
  connectorType = type,
  name?: string
) {
  const executeCommand = vi.fn<CommandConnector['executeCommand']>().mockResolvedValue({ rows: [{ n: 1 }], rowCount: 1 });
  const connector = { ...createMockConnector(connectorType, 'orders'), executeCommand };
  const tool: BuiltinToolConfig = { name: 'execute_command', source: 'orders', ...settings };
  const binding = bindTool(connector, tool, { source: { type, database: 'shop' }, name });
  const handler = createExecuteCommandToolHandler(binding);
  async function run(command: Command, database?: string) {
    const response = await handler({ command, database }, null);
    const payload = parseToolResponse(response);
    expect(response.isError ?? false).toBe(!payload.success);
    return payload;
  }
  return { run, executeCommand, connect: binding.manager.connect };
}

describe('execute_command', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ['mongodb', { count: 'orders' }, undefined, 'count shop.orders', { rows: [{ n: 1 }], count: 1 }],
    ['mongodb', { find: 'items' }, 'archive', 'find archive.items', { rows: [{ n: 1 }], count: 1 }],
    ['redis', ['HGETALL', 'user:1'], undefined, 'HGETALL user:1', { result: { n: 1 } }],
  ] as const)('returns the %s payload and traces %s', async (type, command, database, sql, payload) => {
    const { run, executeCommand } = setup(type, { max_rows: 2 });
    const trace = vi.spyOn(requestStore, 'add');
    expect((await run(command, database)).data).toEqual({ ...payload, source_id: 'orders' });
    expect(executeCommand).toHaveBeenCalledExactlyOnceWith(command, { maxRows: 2, database });
    expect(trace).toHaveBeenCalledWith(expect.objectContaining({ sql, success: true }));

    executeCommand.mockResolvedValueOnce({ rows: [{ n: 1 }], rowCount: 1, truncated: true });
    expect((await run(command, database)).data).toEqual({ ...payload, truncated: true, source_id: 'orders' });
  });

  it.each([
    ['sqlite', 'mongodb', { find: 'orders' }, 'UNSUPPORTED'],
    ['mongodb', 'mongodb', { find: 'orders', tailable: true }, 'INVALID_INPUT'],
    ['mongodb', 'mongodb', {}, 'INVALID_INPUT'],
    ['mongodb', 'mongodb', { explain: {} }, 'INVALID_INPUT'],
    ['redis', 'redis', ['ZCOUNT', 'z', 1.5, 2], 'INVALID_INPUT'],
  ] as const)('rejects %s input before connecting to %s for %j', async (type, connector, command, code) => {
    const { run, connect, executeCommand } = setup(type, {}, connector);
    const result = await run(command);
    expect(result).toMatchObject({ success: false, code });
    if (code === 'UNSUPPORTED') expect(result.error).toContain("Source 'orders' is sqlite");
    expect(connect).not.toHaveBeenCalled();
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('refuses a SQL connector even on a configured MongoDB source', async () => {
    const { run, executeCommand } = setup('mongodb', {}, 'postgres');
    expect(await run({ find: 'orders' })).toMatchObject({ success: false, code: 'UNSUPPORTED' });
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it.each([
    ['mongodb', true, { delete: 'orders' }, 'Only these commands are allowed'],
    ['mongodb', true, { aggregate: 'orders', pipeline: [{ $out: 'copy' }] }, 'may not write'],
    ['redis', false, ['SET', 'key', 'secret'], 'no write mode'],
  ] as const)('blocks %s command %j before dispatch', async (type, readonly, command, reason) => {
    const { run, executeCommand } = setup(type, { readonly });
    expect(await run(command)).toMatchObject({ code: 'READONLY_VIOLATION', error: expect.stringContaining(reason) });
    expect(executeCommand).not.toHaveBeenCalled();
  });

  it('reports a command the connector cannot decode as invalid input', async () => {
    const { run, executeCommand } = setup('mongodb');
    executeCommand.mockRejectedValue(new CommandInputError('Invalid $oid'));
    expect(await run({ find: 'orders' })).toMatchObject({ code: 'INVALID_INPUT', error: 'Invalid $oid' });
  });

  const secret = 'sentinel-card-4111';
  const insert = { insert: 'orders', documents: [{ card: secret }] };
  it.each([
    ['mongodb', insert, { name: 'MongoServerError', code: 13, codeName: 'Unauthorized' }, 'AUTH_FAILED', 'Unauthorized (code 13)'],
    ['mongodb', insert, { name: 'MongoNetworkError' }, 'SOURCE_UNREACHABLE', 'MongoNetworkError'],
    ['mongodb', insert, { name: 'MongoServerError', code: 11000, codeName: 'DuplicateKey' }, 'EXECUTION_ERROR', 'DuplicateKey (code 11000)'],
    ['redis', ['GET', 'user:1'], {}, 'EXECUTION_ERROR', 'WRONGTYPE'],
  ] as const)('keeps values out of the %s trace on %j (%#)', async (type, command, fields, code, error) => {
    const { run, executeCommand } = setup(type);
    const trace = vi.spyOn(requestStore, 'add');
    executeCommand.mockRejectedValue(Object.assign(new Error(`${error} ${secret}`), fields));
    const result = await run(command);
    expect(result).toMatchObject({ success: false, code });
    expect(JSON.stringify(result).includes(secret)).toBe(code === 'EXECUTION_ERROR');
    const sql = type === 'redis' ? 'GET user:1' : 'insert shop.orders';
    expect(trace).toHaveBeenCalledWith(expect.objectContaining({ sql, success: false, error }));
    expect(JSON.stringify(trace.mock.calls)).not.toContain(secret);
  });

  describeRequestTracking('execute_command', (name) => setup('mongodb', {}, 'mongodb', name).run({ count: 'orders' }));
});
