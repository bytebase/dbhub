import { describe, expect, it } from 'vitest';
import { matchRoutes } from 'react-router-dom';
import { routeParams, sourcePath, toolPath } from '../routes';

const routes = [{ path: '/source/:sourceId' }, { path: '/source/:sourceId/tool/:toolName' }];

describe('Workbench links', () => {
  it('keeps ordinary links unchanged', () => {
    expect(toolPath('sales-eu', 'execute_sql')).toBe('/source/sales-eu/tool/execute_sql');
  });

  it.each(['.', '..', ' '])('avoids navigating to an invalid segment %s', id => {
    expect(sourcePath(id)).toBe('/404');
    expect(toolPath(id, 'query')).toBe('/404');
    expect(toolPath('db', id)).toBe('/404');
  });

  it.each(['east/west', 'east%2Fwest', 'a..b', '../shop', 'a/b%2Fc'])('keeps source %s in one segment', id => {
    for (const path of [sourcePath(id), toolPath(id, 'query')]) {
      const { pathname } = new URL(path, 'https://example.org');
      const params = matchRoutes(routes, pathname)?.[0].params;
      expect(routeParams(pathname, params!).sourceId).toBe(id);
    }
  });

  it.each(['sales/west', 'sales%2Fwest', 'sales%252Fwest', 'a/b%2Fc', '../shop'])('restores tool %s exactly', toolName => {
    const sourceId = 'east%2Fwest';
    const { pathname } = new URL(toolPath(sourceId, toolName), 'https://example.org');
    const params = matchRoutes(routes, pathname)![0].params;
    expect(routeParams(pathname, params)).toEqual({ sourceId, toolName });
  });

  it.each(['my@db#123', 'sales?east', 'db%20prod', '東京 db'])('round-trips %s through the router', sourceId => {
    const toolName = 'find#orders?';
    expect(matchRoutes(routes, sourcePath(sourceId))?.[0].params).toEqual({ sourceId });
    expect(matchRoutes(routes, toolPath(sourceId, toolName))?.[0].params).toEqual({ sourceId, toolName });
  });
});
