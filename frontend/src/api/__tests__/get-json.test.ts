import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '../errors';
import { fetchRequests } from '../requests';
import { fetchSource, fetchSources } from '../sources';

afterEach(() => vi.unstubAllGlobals());

it.each([
  [fetchSources, '/api/sources', [{ id: 'shop' }]],
  [() => fetchSource('a ?#'), '/api/sources/a%20%3F%23', { id: 'a ?#' }],
  [() => fetchSource('east/west'), '/api/sources/east%2Fwest', { id: 'east/west' }],
  [() => fetchSource('east%2Fwest'), '/api/sources/east%252Fwest', { id: 'east%2Fwest' }],
  [() => fetchSource('a..b'), '/api/sources/a..b', { id: 'a..b' }],
  [fetchRequests, '/api/requests', { requests: [], total: 0 }],
  [() => fetchRequests('a &/'), '/api/requests?source_id=a%20%26%2F', { requests: [], total: 0 }],
] as const)('reads %s from %s', async (load, url, data) => {
  const fetch = vi.fn(async () => Response.json(data));
  vi.stubGlobal('fetch', fetch);
  expect(await load()).toEqual(data);
  expect(fetch).toHaveBeenCalledWith(url);
});

it.each([
  ['', 'Source ID cannot be empty'],
  ['  ', 'Source ID cannot be empty'],
  ['.', 'Invalid source ID format'],
  ['..', 'Invalid source ID format'],
])('rejects source ID "%s" before fetching', async (id, message) => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(fetchSource(id)).rejects.toMatchObject({ name: 'ApiError', status: 400, message });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [fetchSources, 500, 'application/json', 'Failed to fetch sources: unavailable'],
  [() => fetchSource('shop'), 500, 'application/json', 'Failed to fetch source: unavailable'],
  [() => fetchSource('shop'), 404, 'application/json', 'Source not found: shop'],
  [fetchSources, 500, 'text/plain', 'Failed to fetch sources: Server error'],
  [fetchRequests, 500, 'text/plain', 'Failed to fetch requests: unavailable'],
] as const)('reports %s errors for %i %s', async (load, status, contentType, message) => {
  const statusText = 'Server error';
  vi.stubGlobal('fetch', async () => new Response('{"error":"unavailable"}', {
    status, statusText, headers: { 'content-type': contentType },
  }));
  await expect(load()).rejects.toMatchObject({ name: 'ApiError', status, statusText, message });
});

it.each(['not JSON', ''])('reports malformed success body "%s" as an API error', async body => {
  vi.stubGlobal('fetch', async () => new Response(body, { status: 200, statusText: 'OK' }));
  await expect(fetchSources()).rejects.toMatchObject({
    name: 'ApiError', status: 200, statusText: 'OK', message: 'Invalid JSON response for sources',
  });
});

it('falls back to the HTTP status text for a malformed error response', async () => {
  vi.stubGlobal('fetch', async () => new Response('not JSON', {
    status: 502, statusText: 'Bad Gateway', headers: { 'content-type': 'application/json' },
  }));
  await expect(fetchSources()).rejects.toThrow('Failed to fetch sources: Bad Gateway');
});

it.each([
  [new Error('offline'), 'offline'],
  [null, 'Network error'],
] as const)('normalizes network failures from %s', async (error, message) => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(error));
  await expect(fetchRequests()).rejects.toMatchObject({ name: 'ApiError', status: 0, message });
});

it('keeps the original API error', async () => {
  const error = new ApiError('Denied', 403);
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(error));
  await expect(fetchSource('shop')).rejects.toBe(error);
});
