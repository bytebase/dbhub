import type { Request } from '../types/request';

const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

export function formatRequestTimestamp(timestamp: string, today: string): string {
  const date = new Date(timestamp);
  const day = date.toDateString() === today ? 'Today' : dateFormat.format(date);
  return `${day} ${timeFormat.format(date)}`;
}

// Edge and Opera user agents also identify as Chrome, which can include Safari.
const browsers: [string, RegExp][] = [
  ['Edge', /Edg(?:e|A|iOS)?\/(\d+)/],
  ['Opera', /(?:OPR|Opera)\/(\d+)/],
  ['Chrome', /Chrome\/(\d+)/],
  ['Safari', /Version\/(\d+(?:\.\d+)?)\s+Safari/],
  ['Firefox', /Firefox\/(\d+)/],
];

const apps = [
  ['Claude', 'Claude Desktop'],
  ['Electron', 'Electron App'],
  ['Cursor', 'Cursor'],
];

export function parseUserAgent(ua: string): string {
  for (const [name, pattern] of browsers) {
    if (name === 'Chrome' && (ua.includes('Edg') || ua.includes('OPR'))) continue;
    const match = pattern.exec(ua);
    if (match) return `${name} ${match[1]}`;
  }
  for (const [token, label] of apps) {
    if (ua.includes(token)) return label;
  }
  return /^(\w+)\/[\d.]+/.exec(ua)?.[1] ?? (ua.length > 20 ? ua.slice(0, 20) + '...' : ua);
}

// Requests arrive newest first. The first entry keeps the latest type for a reused source ID.
export function groupRequests<T extends Pick<Request, 'sourceId' | 'sourceType' | 'principal'>>(requests: T[]) {
  const bySource = new Map<string, T[]>();
  let showPrincipal = false;
  for (const request of requests) {
    const group = bySource.get(request.sourceId);
    if (group) group.push(request);
    else bySource.set(request.sourceId, [request]);
    if (request.principal !== undefined) showPrincipal = true;
  }
  const sources = [...bySource]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([sourceId, group]) => ({ sourceId, sourceType: group[0].sourceType, count: group.length }));
  return { bySource, sources, showPrincipal };
}
