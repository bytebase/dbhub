import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SEARCH_OBJECTS_VALUES,
  buildSearchObjectsArgs,
  isSearchDetailLevel,
  isSearchObjectType,
  validateSearchObjects,
} from '../search-objects';

describe('Workbench object search', () => {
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
