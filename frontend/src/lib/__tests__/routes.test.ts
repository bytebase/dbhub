import { describe, expect, it } from 'vitest';
import { matchRoutes } from 'react-router-dom';
import { sourcePath, toolPath } from '../routes';

const routes = [{ path: '/source/:sourceId' }, { path: '/source/:sourceId/tool/:toolName' }];

describe('Workbench links', () => {
  it('keeps ordinary links unchanged', () => {
    expect(toolPath('sales-eu', 'execute_sql')).toBe('/source/sales-eu/tool/execute_sql');
  });

  it.each(['my@db#123', 'sales?east', 'db%20prod', '東京 db'])('round-trips %s through the router', sourceId => {
    const toolName = 'find#orders?';
    expect(matchRoutes(routes, sourcePath(sourceId))?.[0].params).toEqual({ sourceId });
    expect(matchRoutes(routes, toolPath(sourceId, toolName))?.[0].params).toEqual({ sourceId, toolName });
  });
});
