import type { RequestsResponse } from '../types/request';
import { getJson } from './get-json';

export function fetchRequests(sourceId?: string): Promise<RequestsResponse> {
  return getJson('requests', () => sourceId ? `requests?source_id=${encodeURIComponent(sourceId)}` : 'requests');
}
