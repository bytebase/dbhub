import { describe, expect, it } from 'vitest';
import { buildSearchObjectsArgs, validateSearchObjects } from '../search-objects';
import { parseParameterValues, parameterSpec } from '../tool-parameters';
import { readToolInputs, toolQueryWriters } from '../tool-url';

describe('Workbench tool URLs', () => {
  it('restores the first value of each declared custom parameter, including empty strings', () => {
    const query = new URLSearchParams('city=New+York&city=Bath&name=&stale=1&sql=SELECT+1');
    const parameters = ['city', 'name', 'missing'].map(name => ({
      name, type: 'string', required: false, description: '',
    }));
    const { params, sql } = readToolInputs(query, parameters);
    expect(params).toEqual({ city: 'New York', name: '' });
    expect(sql).toBe('SELECT 1');
  });

  it.each(['%0A', '%0D', '%0D%0A'])('keeps tokens separate in single-line parameters with %s', newline => {
    const query = new URLSearchParams(`text=a${newline}b&n=1${newline}2&sql=SELECT%0A1`);
    const parameters = [
      { name: 'text', type: 'string', required: true, description: '' },
      { name: 'n', type: 'integer', required: true, description: '' },
    ];
    const { params, sql } = readToolInputs(query, parameters);
    expect(params).toEqual({ text: 'a b', n: '1 2' });
    expect(parameterSpec('integer').validate!(String(params.n), true)).toBe('Enter a whole number.');
    expect(parseParameterValues(parameters, params)).toEqual({ text: 'a b' });
    expect(sql).toBe('SELECT\n1');
  });

  it('uses the displayed search filters for submission and limit validation', () => {
    const query = new URLSearchParams('object_type=column&pattern=ab%0Acd&schema=te%0Dst&table=my%0D%0Atable&limit=1%0A2');
    const { searchValues } = readToolInputs(query, []);
    expect(searchValues.limit).toBe('1 2');
    expect(validateSearchObjects(searchValues).limit).toBeDefined();
    expect(buildSearchObjectsArgs({ ...searchValues, limit: '12' })).toMatchObject({
      pattern: 'ab cd', schema: 'te st', table: 'my table', limit: 12,
    });
  });

  it.each(['execute_sql', 'explain_sql'] as const)('%s preserves SQL whitespace and drops blank SQL', kind => {
    const query = new URLSearchParams('keep=1&sql=old');
    const inputs = readToolInputs(query, []);
    toolQueryWriters[kind](query, { ...inputs, sql: ' SELECT 1\n' });
    expect(query.toString()).toBe('keep=1&sql=+SELECT+1%0A');
    toolQueryWriters[kind](query, { ...inputs, sql: ' \n' });
    expect(query.toString()).toBe('keep=1');
  });

  it('replaces custom parameters, preserving reserved SQL and falsy values', () => {
    const query = new URLSearchParams('old=1&sql=keep&name=clear');
    const params = { count: 0, active: false, ids: ['a', 'b'], name: '', missing: undefined };
    toolQueryWriters.custom(query, { ...readToolInputs(query, []), params });
    expect(Object.fromEntries(query)).toEqual({ sql: 'keep', count: '0', active: 'false', ids: 'a,b' });
  });

  it('updates and clears a custom parameter named sql across reloads', () => {
    const parameters = [{ name: 'sql', type: 'string', required: false, description: 'Text' }];
    const query = new URLSearchParams('sql=old&sql=duplicate');
    const inputs = readToolInputs(query, parameters);
    inputs.params.sql = 'new';
    toolQueryWriters.custom(query, inputs);
    expect(query.getAll('sql')).toEqual(['new']);

    inputs.params.sql = '';
    toolQueryWriters.custom(query, inputs);
    expect(readToolInputs(query, parameters).params).toEqual({});
  });

  it('falls back to search defaults for unknown options and preserves an empty pattern', () => {
    const query = new URLSearchParams('object_type=invalid&detail_level=bad&pattern=');
    expect(readToolInputs(query, []).searchValues).toEqual({
      object_type: 'table', detail_level: 'names', pattern: '', schema: '', table: '', limit: '100',
    });
  });

  it.each([
    ['object_type=table&detail_level=names&pattern=%25&limit=100', ''],
    ['object_type=invalid&detail_level=bad&limit=+', ''],
    ['object_type=schema&schema=db&table=t', 'object_type=schema'],
    ['object_type=view&schema=+db+&table=t', 'object_type=view&schema=db'],
    ['object_type=index&schema=db&table=+t+&limit=+20+', 'object_type=index&schema=db&table=t&limit=20'],
    ['object_type=column&detail_level=full&pattern=&table=t', 'object_type=column&detail_level=full&pattern=&table=t'],
    ['pattern=+abc%25&limit=bad', 'pattern=+abc%25&limit=bad'],
  ])('normalizes search filters from %s without changing unrelated keys', (raw, expected) => {
    const query = new URLSearchParams('keep=1&' + raw);
    toolQueryWriters.search_objects(query, readToolInputs(query, []));
    expect(query.toString()).toBe(expected ? 'keep=1&' + expected : 'keep=1');
  });

  it.each(['health_check', 'execute_command'] as const)('%s leaves the URL alone', kind => {
    expect(toolQueryWriters[kind]).toBeNull();
  });
});
