import type { DataSource } from '../types/datasource';
import { ApiError } from './errors';
import { sourceIdSegment } from '../lib/routes';
import { getJson } from './get-json';

export function fetchSources(): Promise<DataSource[]> {
  return getJson('sources', () => 'sources');
}

export function fetchSource(sourceId: string): Promise<DataSource> {
  return getJson('source', () => {
    const segment = sourceIdSegment(sourceId);
    if (!segment) throw new ApiError(sourceId.trim() ? 'Invalid source ID format' : 'Source ID cannot be empty', 400);
    return `sources/${segment}`;
  }, `Source not found: ${sourceId}`);
}
