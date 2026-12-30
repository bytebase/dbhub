import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SEARCH_OBJECTS_VALUES,
  DETAIL_LEVEL_OPTIONS,
  OBJECT_TYPE_OPTIONS,
  buildSearchObjectsArgs,
  formatSearchObjectsCall,
  isSearchDetailLevel,
  isSearchObjectType,
  validateSearchObjects,
} from '../search-objects';

describe('Workbench object search', () => {
  it('preserves the presentation order and labels of both menus', () => {
    expect(OBJECT_TYPE_OPTIONS.map(option => option.label)).toEqual([
      'Schema', 'Table', 'View', 'Column', 'Procedure', 'Function', 'Index',
    ]);
    expect(DETAIL_LEVEL_OPTIONS.map(option => option.label)).toEqual([
      'Names (minimal)', 'Summary (metadata)', 'Full (all details)',
    ]);
  });

  it('shows the effective limit and omits hidden filters in the result label', () => {
    const args = buildSearchObjectsArgs({ ...DEFAULT_SEARCH_OBJECTS_VALUES, table: 'hidden', limit: '' });
    expect(formatSearchObjectsCall('search_objects_app', args)).toBe(
      'search_objects_app(object_type=table, pattern=%, detail_level=names, limit=100)'
    );
  });

  it('uses the default pattern and lets the server supply an omitted limit', () => {
    const values = { ...DEFAULT_SEARCH_OBJECTS_VALUES, limit: ' ', pattern: ' ' };
    expect(validateSearchObjects(values)).toEqual({});
    expect(buildSearchObjectsArgs(values)).toEqual({ object_type: 'table', detail_level: 'names', pattern: '%' });
  });

  it.each([
    ['0', false], ['1', true], ['1000', true], ['1001', false], ['1.5', false], ['abc', false],
    ['1.0000000000000001', false], ['0x10', false], ['1e2', true], ['1e999', false],
  ] as const)('checks the limit %s', (limit, valid) => {
    const values = { ...DEFAULT_SEARCH_OBJECTS_VALUES, limit };
    expect(validateSearchObjects(values)).toEqual(valid ? {} : { limit: 'Enter a whole number between 1 and 1000.' });
  });

  it.each([
    ['schema', {}],
    ['table', { schema: 'app' }],
    ['view', { schema: 'app' }],
    ['column', { schema: 'app', table: 'users' }],
    ['procedure', { schema: 'app' }],
    ['function', { schema: 'app' }],
    ['index', { schema: 'app', table: 'users' }],
  ] as const)('applies only the filters supported by %s', (object_type, filters) => {
    expect(isSearchObjectType(object_type)).toBe(true);
    const values = { ...DEFAULT_SEARCH_OBJECTS_VALUES, object_type, schema: ' app ', table: ' users ' };
    expect(buildSearchObjectsArgs(values)).toEqual({
      object_type, detail_level: 'names', pattern: '%', limit: 100, ...filters,
    });
    expect(validateSearchObjects({ ...values, schema: ' ' })).toEqual(
      'table' in filters ? { schema: 'Enter a schema when filtering by table.' } : {}
    );
  });

  it.each(['column', 'index'] as const)('allows a blank table without a schema for %s', object_type => {
    const values = { ...DEFAULT_SEARCH_OBJECTS_VALUES, object_type, table: ' ' };
    expect(validateSearchObjects(values)).toEqual({});
    expect(buildSearchObjectsArgs(values)).not.toHaveProperty('table');
  });

  it.each(['names', 'summary', 'full'])('accepts the %s detail level', level => {
    expect(isSearchDetailLevel(level)).toBe(true);
  });

  it.each([null, '', 'unknown', 'constructor', '__proto__'])('rejects invalid option %s', value => {
    expect(isSearchObjectType(value)).toBe(false);
    expect(isSearchDetailLevel(value)).toBe(false);
  });
});
