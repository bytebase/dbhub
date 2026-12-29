import type { DataSource } from '../types/datasource';
import { ApiError } from './errors';
import { getJson } from './get-json';

export function fetchSources(): Promise<DataSource[]> {
  return getJson('sources', () => 'sources');
}

export function fetchSource(sourceId: string): Promise<DataSource> {
  return getJson('source', () => {
    if (!sourceId || sourceId.trim() === '') {
      throw new ApiError('Source ID cannot be empty', 400);
    }
    if (sourceId.includes('/') || sourceId.includes('..')) {
      throw new ApiError('Invalid source ID format', 400);
    }
    return `sources/${encodeURIComponent(sourceId)}`;
  }, `Source not found: ${sourceId}`);
}
