import { describe, it, expect } from 'vitest';
import { getToolsForSource } from '../../api/tools.js';
import { prepareConfig } from '../../config/prepare.js';
import { ConnectorManager } from '../../connectors/manager.js';
import { builtinToolNames, toolsAreReadOnly } from '../builtin-tools.js';
import { COMMAND_ENGINES } from '../command-engines.js';
import { buildSourceDescriptionPrefix } from '../index.js';

describe('toolsAreReadOnly', () => {
  const source = 'shop';

  it.each([
    ['execute_sql with readonly = true', [{ name: 'execute_sql', source, readonly: true }]],
    [
      'read-only execute_sql alongside search_objects',
      [{ name: 'execute_sql', source, readonly: true }, { name: 'search_objects', source }],
    ],
    ['search_objects only', [{ name: 'search_objects', source }]],
    [
      'the opt-in built-ins, which never write',
      [{ name: 'explain_sql', source }, { name: 'health_check', source }],
    ],
    [
      'a custom tool with readonly = true',
      [{ name: 'top_customers', source, readonly: true }],
    ],
  ])('is true for %s', (_label, tools) => {
    expect(toolsAreReadOnly(source, tools)).toBe(true);
  });

  it.each([
    ['no tools at all (the default execute_sql is writable)', []],
    ['undefined tools', undefined],
    ['execute_sql without readonly', [{ name: 'execute_sql', source }]],
    ['execute_sql with readonly = false', [{ name: 'execute_sql', source, readonly: false }]],
    [
      'a custom tool without readonly next to a read-only execute_sql',
      [{ name: 'execute_sql', source, readonly: true }, { name: 'archive_orders', source }],
    ],
    [
      'tools that all belong to another source',
      [{ name: 'execute_sql', source: 'other', readonly: true }],
    ],
  ])('is false for %s', (_label, tools) => {
    expect(toolsAreReadOnly(source, tools)).toBe(false);
  });

  it('judges each source by its own tools', () => {
    const tools = [
      { name: 'execute_sql', source: 'shop', readonly: true },
      { name: 'execute_sql', source: 'scratch' },
    ];

    expect(toolsAreReadOnly('shop', tools)).toBe(true);
    expect(toolsAreReadOnly('scratch', tools)).toBe(false);
  });
});

describe('prepared tools', () => {
  const config = prepareConfig({
    sources: [
      { id: 'app', type: 'sqlite', database: ':memory:', description: 'Production' },
      { id: 'other', type: 'sqlite', database: ':memory:' },
      { id: 'docs', type: 'mongodb', dsn: 'mongodb://localhost/shop' },
      { id: 'cache', type: 'redis', dsn: 'redis://localhost/0' },
    ],
    tools: [
      { name: 'execute_sql', source: 'app', readonly: true, max_rows: 10 },
      { name: 'search_objects', source: 'app' },
      { name: 'explain_sql', source: 'app' },
      { name: 'health_check', source: 'app' },
      { name: 'execute_sqlfoo', source: 'app', statement: 'SELECT 1', description: 'Custom SQL' },
    ],
  }, new ConnectorManager());
  const app = getToolsForSource('app', config);

  it('lists each built-in with its MCP name, description and input fields', () => {
    const seen = new Set<string>();
    for (const { name, sourceId, tool, config: mcp } of config.tools.definitions) {
      const listed = getToolsForSource(sourceId, config).find((t) => t.name === name)!;
      if (listed.kind === 'custom') continue;
      seen.add(listed.kind);
      expect(listed.kind).toBe(tool.name);
      expect(name).toBe(`${tool.name}_${sourceId}`);
      expect(listed.description).toBe(mcp.description);
      expect(!!listed.readonly).toBe(mcp.annotations.readOnlyHint);
      expect(listed.parameters.map((p) => p.name)).toEqual(Object.keys(mcp.inputSchema.shape));
    }
    expect(seen).toEqual(new Set(builtinToolNames));
  });

  it('keeps the source prefix, effective access and row limit in the description', () => {
    expect(app[0].description).toContain("Production. Execute SQL queries on the 'app' sqlite database [READ-ONLY MODE] (limited to 10 rows");
    expect(getToolsForSource('other', config)[0].description).toBe("Execute SQL queries on the 'other' sqlite database");
    expect(app.find((t) => t.kind === 'health_check')).toMatchObject({ parameters: [], readonly: true });
    expect(app.find((t) => t.kind === 'explain_sql')?.description).toContain('without running it');
  });

  it('keeps a custom tool with a built-in prefix distinct', () => {
    expect(app.find((t) => t.name === 'execute_sqlfoo')).toMatchObject({ kind: 'custom', statement: 'SELECT 1' });
  });

  it('lists defaulted search inputs as optional and preserves the integer limit', () => {
    const search = app.find((t) => t.kind === 'search_objects')!;
    expect(search.parameters.filter((p) => p.required).map((p) => p.name)).toEqual(['object_type']);
    expect(search.parameters.find((p) => p.name === 'limit')).toMatchObject({ type: 'integer', required: false });
  });

  it.each([['docs', 'mongodb'], ['cache', 'redis']] as const)(
    'defaults %s to its own command schema and search',
    (id, engine) => {
      expect(getToolsForSource(id, config).map((tool) => tool.kind)).toEqual(['execute_command', 'search_objects']);
      const command = config.tools.definitions.find((d) => d.name === `execute_command_${id}`)!;
      expect(command.config.inputSchema).toBe(COMMAND_ENGINES[engine].inputSchema);
    }
  );
});

describe('buildSourceDescriptionPrefix', () => {
  it.each([
    [undefined, ''], ['', ''], ['   ', ''], ['\t\n', ''],
    ['Prod DB', 'Prod DB. '], ['Prod DB.', 'Prod DB. '], ['Prod DB!', 'Prod DB! '],
    ['Query me?', 'Query me? '], ['Details below:', 'Details below: '],
    ['  Prod DB  ', 'Prod DB. '], ['  Prod DB.  ', 'Prod DB. '],
    ['Line 1\nLine 2', 'Line 1\nLine 2. '], ['Line A, Line B.', 'Line A, Line B. '],
    ['(read-only)', '(read-only). '], ['Clause 1; clause 2', 'Clause 1; clause 2. '],
  ])('turns %j into %j', (description, expected) => {
    expect(buildSourceDescriptionPrefix(description)).toBe(expected);
  });
});
