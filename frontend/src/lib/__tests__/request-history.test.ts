import { describe, expect, it } from 'vitest';
import { formatRequestTimestamp, parseUserAgent, groupRequests } from '../request-history';

describe('request history', () => {
  it('formats each timestamp relative to the same local day', () => {
    const now = new Date(2026, 0, 1, 0, 0, 1);
    const before = new Date(now.getTime() - 2000);
    const time = (date: Date) => date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const day = before.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    expect(formatRequestTimestamp(now.toISOString(), now.toDateString())).toBe(`Today ${time(now)}`);
    expect(formatRequestTimestamp(before.toISOString(), now.toDateString())).toBe(`${day} ${time(before)}`);
  });

  it.each([
    ['Chrome/138 Safari/537 Edg/139', 'Edge 139'],
    ['Chrome/138 EdgiOS/135', 'Edge 135'],
    ['Chrome/138 OPR/120', 'Opera 120'],
    ['Chrome/138.1 Safari/537', 'Chrome 138'],
    ['Chrome/138 Edg', 'Chrome'],
    ['Version/18.2 Safari/605.1', 'Safari 18.2'],
    ['Firefox/133.1', 'Firefox 133'],
    ['Claude Electron', 'Claude Desktop'],
    ['Electron Cursor', 'Electron App'],
    ['Cursor/0.5', 'Cursor'],
    ['client/1.2', 'client'],
    ['stdio', 'stdio'],
    ['a long unrecognized client', 'a long unrecognized ...'],
  ])('labels %s as %s', (ua, expected) => {
    expect(parseUserAgent(ua)).toBe(expected);
  });

  it('counts sources in the original case-sensitive sort order', () => {
    const requests = ['z', 'a', 'Z', 'constructor'].map(sourceId => ({ sourceId, sourceType: 'sqlite' as const }));
    const older = { sourceId: 'z', sourceType: 'postgres' as const, principal: 'alice' };
    const { sources, bySource, showPrincipal } = groupRequests([...requests, older]);
    expect(sources.map(({ sourceId, count }) => [sourceId, count])).toEqual([['Z', 1], ['a', 1], ['constructor', 1], ['z', 2]]);
    expect(sources.at(-1)?.sourceType).toBe('sqlite');
    expect(bySource.get('z')).toEqual([requests[0], older]);
    expect(showPrincipal).toBe(true);
    expect(groupRequests(requests).showPrincipal).toBe(false);
    expect(groupRequests([])).toEqual({ sources: [], bySource: new Map(), showPrincipal: false });
  });
});
