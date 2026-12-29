import type { Request } from '../types/request';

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

export function sourceCounts(requests: Pick<Request, 'sourceId'>[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const { sourceId } of requests) {
    counts.set(sourceId, (counts.get(sourceId) ?? 0) + 1);
  }
  return [...counts.keys()].sort().map(id => [id, counts.get(id)!]);
}
