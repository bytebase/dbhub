export function sourcePath(sourceId: string): string {
  return `/source/${encodeURIComponent(sourceId)}`;
}

export function toolPath(sourceId: string, toolName: string): string {
  return `${sourcePath(sourceId)}/tool/${encodeURIComponent(toolName)}`;
}
