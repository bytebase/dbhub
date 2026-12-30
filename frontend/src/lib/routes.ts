import { useLocation, useParams } from 'react-router-dom';

// A slash inside an encoded segment is data. Only whole dot segments navigate.
export function sourceIdSegment(sourceId: string): string | undefined {
  if (!sourceId.trim() || sourceId === '.' || sourceId === '..') return;
  return encodeURIComponent(sourceId);
}

export function sourcePath(sourceId: string): string {
  const segment = sourceIdSegment(sourceId);
  return segment ? `/source/${segment}` : '/404';
}

// React Router decodes both %2F and %252F to a slash. Read the original
// segment once in that case so literal percent escapes identify the right source.
export function routeSourceId(pathname: string, sourceId?: string): string | undefined {
  if (!sourceId?.includes('/')) return sourceId;
  try {
    return decodeURIComponent(pathname.split('/')[2]);
  } catch {
    return undefined;
  }
}

export function useSourceParams() {
  const { sourceId, toolName } = useParams<'sourceId' | 'toolName'>();
  const { pathname } = useLocation();
  return { sourceId: routeSourceId(pathname, sourceId), toolName };
}

export function toolPath(sourceId: string, toolName: string): string {
  return `${sourcePath(sourceId)}/tool/${encodeURIComponent(toolName)}`;
}
