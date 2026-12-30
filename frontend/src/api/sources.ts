import type { DataSource } from '../types/datasource';
import { ApiError } from './errors';
import { routeSegment } from '../lib/routes';
import { getJson } from './get-json';

export function fetchSources(): Promise<DataSource[]> {
  return getJson('sources', () => 'sources');
}

export function fetchSource(sourceId: string): Promise<DataSource> {
  return getJson('source', () => {
    const segment = routeSegment(sourceId);
    if (!segment) throw new ApiError(sourceId.trim() ? 'Invalid source ID format' : 'Source ID cannot be empty', 400);
    return `sources/${segment}`;
  }, `Source not found: ${sourceId}`);
}
