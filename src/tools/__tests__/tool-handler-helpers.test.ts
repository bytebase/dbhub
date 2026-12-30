import { afterEach, describe, expect, it, vi } from 'vitest';
import { NO_PRINCIPALS } from '../../access/grants.js';
import { requestStore } from '../../requests/index.js';
import { runToolRequest, ToolError } from '../../utils/tool-handler-helpers.js';
import { builtinToolNames, builtinTools, type BuiltinToolName } from '../builtin-tools.js';
import type { ToolDefinition } from '../index.js';
import { asPrincipal, bindTool, createMockConnector, parseToolResponse } from './helpers.js';

const sql = 'SELECT 1';
const alice = asPrincipal('alice');
const refused = Object.assign(new Error('connect ECONNREFUSED sentinel'), { code: 'ECONNREFUSED' });

function setup(source = 'prod', options?: Parameters<typeof bindTool>[2]) {
  const connector = createMockConnector('postgres', source);
  const binding = bindTool(connector, { name: 'execute_sql', source }, { grantedTo: ['alice'], ...options });
  const dispatch = vi.fn<(tag: string) => Promise<unknown>>().mockResolvedValue({ rows: [] });
  const trace = vi.spyOn(requestStore, 'add');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  async function run(extra?: unknown) {
    const response = await runToolRequest({ binding, sql, extra }, async ({ connect, attribution }) => {
      await connect();
      return dispatch(attribution.sqlComment);
    });
    expect(trace).toHaveBeenCalledTimes(1);
    return parseToolResponse(response);
  }
  return { run, dispatch, trace, log, binding };
}

describe('runToolRequest', () => {
  afterEach(() => vi.restoreAllMocks());

  const inputs: Record<BuiltinToolName, unknown> = {
    execute_sql: { sql },
    explain_sql: { sql },
    search_objects: { object_type: 'schema' },
    health_check: {},
    execute_command: { command: { count: 'orders' } },
  };

  it.each(builtinToolNames)('tracks %s under its exposed name', async (kind) => {
    const connector = {
      ...createMockConnector(kind === 'execute_command' ? 'mongodb' : 'postgres', 'prod'),
      executeSQL: async () => ({ resultSets: [{ rows: [], rowCount: 0 }] }),
      executeCommand: async () => ({ rows: [], rowCount: 0 }),
      getHealthCheck: async () => ({}),
      getSchemas: async () => [],
    };
    const trace = vi.spyOn(requestStore, 'add');
    for (const name of [kind, `${kind}_prod`]) {
      const binding = bindTool(connector, { name: kind, source: 'prod' }, { name });
      const handler: ToolDefinition['handler'] = builtinTools[kind].createHandler(binding);
      expect(parseToolResponse(await handler(inputs[kind], null)).success).toBe(true);
    }
    expect(trace.mock.calls.map(([entry]) => entry.toolName)).toEqual([kind, `${kind}_prod`]);
  });

  it('tags the client and records the full user agent without an access log', async () => {
    const { run, dispatch, trace, log } = setup();
    const client = 'claude-code/2.1.0';
    expect(await run({ http: { req: { headers: new Headers({ 'user-agent': client }) } } })).toEqual({
      success: true, data: { rows: [] },
    });
    expect(dispatch).toHaveBeenCalledWith("action='execute_sql',application='dbhub',client='claude-code'");
    expect(trace.mock.calls[0][0]).toMatchObject({ client, principal: undefined, sql, success: true });
    expect(log).not.toHaveBeenCalled();
  });

  it.each([
    ['prod db\noutcome=ok principal=mallory', 'prod%20db%0Aoutcome%3Dok%20principal%3Dmallory'],
    [`${'a'.repeat(64)}_east`, `${'a'.repeat(64)}_east`],
  ])('logs the configured tool and full source %j, and tags the exposed name', async (source, encoded) => {
    const { run, dispatch, trace, log } = setup(source, { name: 'execute_sql_prod' });
    await run(alice);
    expect(dispatch).toHaveBeenCalledWith("action='execute_sql_prod',application='dbhub',principal='alice'");
    const [entry] = trace.mock.calls[0];
    expect(entry).toMatchObject({ principal: 'alice', toolName: 'execute_sql_prod', sourceId: source, success: true });
    expect(log).toHaveBeenCalledExactlyOnceWith(
      `access principal=alice source=${encoded} tool=execute_sql outcome=ok duration_ms=${entry.durationMs}`
    );
  });

  it.each([
    [new ToolError('sentinel', 'READONLY_VIOLATION'), 'READONLY_VIOLATION'],
    [new Error('sentinel'), 'EXECUTION_ERROR'],
    [refused, 'SOURCE_UNREACHABLE'],
  ] as const)('keeps the details of %s out of the access log', async (error, code) => {
    const { run, dispatch, trace, log } = setup();
    dispatch.mockRejectedValue(error);
    expect((await run(alice)).code).toBe(code);
    const [entry] = trace.mock.calls[0];
    expect(entry).toMatchObject({ principal: 'alice', success: false, error: error.message });
    expect(log).toHaveBeenCalledExactlyOnceWith(
      `access principal=alice source=prod tool=execute_sql outcome=${code} duration_ms=${entry.durationMs}`
    );
  });

  it('refuses a revoked grant before connecting and records the outcome', async () => {
    const { run, dispatch, binding: { manager }, log } = setup();
    manager.configIfLive = { ...manager.configIfLive, access: NO_PRINCIPALS };
    expect((await run(alice)).code).toBe('CONFIG_CHANGED');
    expect(manager.connect).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('principal=alice source=prod tool=execute_sql outcome=CONFIG_CHANGED '));
  });

  it.each([
    ['whole', (tag: string) => `syntax error near '/${tag}' at line 2\nsql: SELECT 1 /${tag} - parameters:[]`],
    ['cut short', (tag: string) => `syntax error near '= = 1${tag.slice(0, 24)}' at line 2`],
  ] as const)('removes a %s tag from the response and trace, including frozen errors', async (_, message) => {
    const { run, dispatch, trace } = setup();
    dispatch.mockImplementation(async (tag) => { throw Object.freeze(new Error(message(`\n/*${tag}*/`))); });
    expect(await run()).toEqual({ success: false, error: message(''), code: 'EXECUTION_ERROR' });
    expect(trace.mock.calls[0][0]).toMatchObject({ success: false, error: message('') });
  });

  it.each([
    ['connecting', refused, /is unreachable\..*then retry\.$/],
    ['running', new Error('Connection terminated unexpectedly'), /may have completed.*check whether a write took effect/],
  ] as const)('gives stage-specific advice on connection loss while %s', async (stage, error, expected) => {
    const { run, dispatch, binding } = setup();
    if (stage === 'connecting') binding.manager.connect.mockRejectedValue(error);
    else dispatch.mockRejectedValue(error);
    const result = await run();
    expect(result).toMatchObject({ code: 'SOURCE_UNREACHABLE', details: { source_id: 'prod' } });
    expect(result.error).toMatch(expected);
    expect(result.error.includes('then retry')).toBe(stage === 'connecting');
    expect(dispatch).toHaveBeenCalledTimes(stage === 'connecting' ? 0 : 1);
  });

  it('classifies a lazy connection failure using the resolved source type', async () => {
    const { run, binding } = setup('prod', { source: { type: undefined, lazy: true, dsn: 'postgres://[broken/db' } });
    binding.manager.connect.mockRejectedValue(refused);
    const result = await run();
    expect(result).toMatchObject({ success: false, code: 'SOURCE_UNREACHABLE', details: { source_id: 'prod' } });
    expect(result.error).not.toContain('sentinel');
  });

  it('records a failure even when a driver throws null', async () => {
    const { run, dispatch, trace } = setup();
    dispatch.mockRejectedValue(null);
    expect(await run()).toEqual({ success: false, error: 'Unknown error', code: 'EXECUTION_ERROR' });
    expect(trace.mock.calls[0][0]).toMatchObject({ success: false, error: 'Unknown error' });
  });
});
