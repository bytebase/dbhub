import { useLocation, useParams } from 'react-router-dom';

// A slash inside an encoded segment is data. Only whole dot segments navigate.
export function routeSegment(value: string): string | undefined {
  if (!value.trim() || value === '.' || value === '..') return;
  return encodeURIComponent(value);
}

export function sourcePath(sourceId: string): string {
  const segment = routeSegment(sourceId);
  return segment ? `/source/${segment}` : '/404';
}

export function toolPath(sourceId: string, toolName: string): string {
  const source = routeSegment(sourceId);
  const tool = routeSegment(toolName);
  return source && tool ? `/source/${source}/tool/${tool}` : '/404';
}

// React Router decodes both %2F and %252F to a slash. Read those segments
// once from the original path so literal escapes keep their meaning.
export function routeParams(pathname: string, params: { sourceId?: string; toolName?: string }) {
  function segment(value: string | undefined, index: number) {
    if (!value?.includes('/')) return value;
    try {
      return decodeURIComponent(pathname.split('/')[index]);
    } catch {
      return undefined;
    }
  }
  return { sourceId: segment(params.sourceId, 2), toolName: segment(params.toolName, 4) };
}

export function useSourceParams() {
  const params = useParams<'sourceId' | 'toolName'>();
  const { pathname } = useLocation();
  return routeParams(pathname, params);
}
