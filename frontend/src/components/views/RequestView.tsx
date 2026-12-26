import { useEffect, useState } from 'react';
import { Check, Copy, History } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Dialog, DialogTrigger, DialogPopup, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '../ui/dialog';
import { fetchRequests } from '../../api/requests';
import { fetchSources } from '../../api/sources';
import { ApiError } from '../../api/errors';
import { DB_LOGOS } from '../../lib/db-logos';
import { PageLoading, PageLoadError } from '../WorkbenchState';
import { Button } from '../ui/button';
import LockIcon from '../icons/LockIcon';
import type { Request } from '../../types/request';
import type { DatabaseType } from '../../types/datasource';

function formatTime(timestamp: string): string {
  const date = new Date(timestamp);
  return date.toLocaleTimeString(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatDate(timestamp: string): string {
  const date = new Date(timestamp);
  const today = new Date();
  const isToday = date.toDateString() === today.toDateString();

  if (isToday) {
    return 'Today';
  }

  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

function parseUserAgent(ua: string): string {
  // Check for common browsers in order of specificity
  // Edge (Chromium-based)
  const edgeMatch = ua.match(/Edg(?:e|A|iOS)?\/(\d+)/);
  if (edgeMatch) return `Edge ${edgeMatch[1]}`;

  // Opera
  const operaMatch = ua.match(/(?:OPR|Opera)\/(\d+)/);
  if (operaMatch) return `Opera ${operaMatch[1]}`;

  // Chrome (must check after Edge/Opera since they include Chrome in UA)
  const chromeMatch = ua.match(/Chrome\/(\d+)/);
  if (chromeMatch && !ua.includes('Edg') && !ua.includes('OPR')) {
    return `Chrome ${chromeMatch[1]}`;
  }

  // Safari (must check after Chrome since Chrome includes Safari in UA)
  const safariMatch = ua.match(/Version\/(\d+(?:\.\d+)?)\s+Safari/);
  if (safariMatch) return `Safari ${safariMatch[1]}`;

  // Firefox
  const firefoxMatch = ua.match(/Firefox\/(\d+)/);
  if (firefoxMatch) return `Firefox ${firefoxMatch[1]}`;

  // Claude Desktop / Electron apps
  if (ua.includes('Claude')) return 'Claude Desktop';
  if (ua.includes('Electron')) return 'Electron App';

  // Cursor
  if (ua.includes('Cursor')) return 'Cursor';

  // Generic fallback - try to extract something useful
  const genericMatch = ua.match(/^(\w+)\/[\d.]+/);
  if (genericMatch) return genericMatch[1];

  return ua.length > 20 ? ua.substring(0, 20) + '...' : ua;
}

function RequestTextDialog({ title, text, children, className }: {
  title: string;
  text: string;
  children: React.ReactNode;
  className: string;
}) {
  const [copyStatus, setCopyStatus] = useState('');
  return (
    <Dialog onOpenChange={() => setCopyStatus('')}>
      <DialogTrigger className={className} aria-label={`View ${title.toLowerCase()}`}>
        {children}
      </DialogTrigger>
      <DialogPopup className="max-w-2xl motion-reduce:transition-none">
        <DialogHeader>
          <DialogTitle className="text-section pe-8">{title}</DialogTitle>
          <DialogDescription>Select text or copy the full value.</DialogDescription>
        </DialogHeader>
        <pre tabIndex={0} className="mx-6 max-h-[50dvh] min-h-0 overflow-auto whitespace-pre-wrap rounded-lg border border-border bg-muted p-3 font-mono text-code [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-ring">
          {text}
        </pre>
        <DialogFooter variant="bare" className="items-center">
          <p role="status" className="text-caption text-muted-foreground">{copyStatus}</p>
          <Button variant="outline" className="min-h-9 pointer-coarse:min-h-11" onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              setCopyStatus('Copied');
            } catch {
              setCopyStatus('Could not copy. Select the text and copy it manually.');
            }
          }}>
            {copyStatus === 'Copied' ? <Check className="size-4" /> : <Copy className="size-4" />}
            Copy
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function StatusBadge({ success, error }: { success: boolean; error?: string }) {
  const icon = (
    <svg aria-hidden="true" className="size-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={success ? 'M5 13l4 4L19 7' : 'M6 18L18 6M6 6l12 12'} />
    </svg>
  );
  if (!success && error) {
    return (
      <RequestTextDialog title="Request error" text={error} className="inline-flex min-h-9 min-w-9 items-center justify-center rounded-md text-destructive-foreground hover:bg-destructive/10 pointer-coarse:min-h-11 pointer-coarse:min-w-11 focus-visible:outline-2 focus-visible:outline-ring">
        {icon}
      </RequestTextDialog>
    );
  }
  return <span role="img" aria-label={success ? 'Succeeded' : 'Failed'} className={success ? 'text-success-foreground' : 'text-destructive-foreground'}>{icon}</span>;
}

export default function RequestView() {
  const [requests, setRequests] = useState<Request[]>([]);
  const [sourceTypes, setSourceTypes] = useState<Record<string, DatabaseType>>({});
  const [toolReadonly, setToolReadonly] = useState<Record<string, boolean>>({});
  const [isLoading, setIsLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [selectedSource, setSelectedSource] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setIsLoading(true);
    setError(null);
    Promise.all([fetchRequests(), fetchSources()])
      .then(([requestsData, sourcesData]) => {
        if (!active) return;
        setRequests(requestsData.requests);
        const typeMap: Record<string, DatabaseType> = {};
        const readonlyMap: Record<string, boolean> = {};
        for (const source of sourcesData) {
          typeMap[source.id] = source.type;
          for (const tool of source.tools) {
            if (tool.readonly) {
              readonlyMap[tool.name] = true;
            }
          }
        }
        setSourceTypes(typeMap);
        setToolReadonly(readonlyMap);
        setIsLoading(false);
      })
      .catch((err) => {
        if (!active) return;
        console.error('Failed to fetch data:', err);
        const message = err instanceof ApiError ? err.message : 'Failed to load data';
        setError(message);
        setIsLoading(false);
      });
    return () => { active = false; };
  }, [loadAttempt]);

  // Get unique source IDs from requests
  const sourceIds = [...new Set(requests.map((r) => r.sourceId))].sort();

  // Shown only when access control is in use. Decided over every request, so
  // the table keeps its columns when the source filter changes.
  const showPrincipal = requests.some((r) => r.principal !== undefined);

  // Filter requests based on selected source
  const filteredRequests = selectedSource
    ? requests.filter((r) => r.sourceId === selectedSource)
    : requests;

  if (isLoading) return <PageLoading label="Loading recent requests…" layout="table" />;

  if (error) return <PageLoadError title="Could not load recent requests" message={error} onRetry={() => setLoadAttempt(attempt => attempt + 1)} />;

  return (
    <div className="container mx-auto px-4 py-6 sm:px-8 sm:py-10 max-w-6xl">
      <div className="space-y-6">
        <div>
          <h1 className="text-page text-foreground mb-2">Recent requests</h1>
          <p className="text-muted-foreground text-body max-w-prose text-pretty">
            Up to 100 requests per source
          </p>
        </div>

        {requests.length > 0 && (
          <>
            <div className="flex flex-wrap gap-2">
              <button
                aria-pressed={selectedSource === null}
                onClick={() => setSelectedSource(null)}
                className={`min-h-9 pointer-coarse:min-h-11 px-3 py-1 text-label tabular-nums whitespace-nowrap rounded-md transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${
                  selectedSource === null
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-muted text-muted-foreground hover:bg-accent hover:text-accent-foreground'
                }`}
              >
                All ({requests.length})
              </button>
              {sourceIds.map((sourceId) => {
                const count = requests.filter((r) => r.sourceId === sourceId).length;
                const dbType = sourceTypes[sourceId];
                return (
                  <button
                    key={sourceId}
                    aria-pressed={selectedSource === sourceId}
                    onClick={() => setSelectedSource(sourceId)}
                    className={`min-h-9 pointer-coarse:min-h-11 px-3 py-1 text-label tabular-nums whitespace-nowrap rounded-md transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring flex items-center gap-1.5 ${
                      selectedSource === sourceId
                        ? 'bg-primary text-primary-foreground'
                        : 'bg-muted text-muted-foreground hover:bg-accent hover:text-accent-foreground'
                    }`}
                  >
                    {dbType && (
                      <img
                        src={DB_LOGOS[dbType]}
                        alt={`${dbType} logo`}
                        className="w-4 h-4"
                      />
                    )}
                    {sourceId} ({count})
                  </button>
                );
              })}
            </div>
            <div className="overflow-x-auto rounded-xl border border-border bg-card">
              <table className="w-full">
              <thead>
                <tr className="border-b-[length:var(--border-hairline)] border-border bg-muted">
                  <th className="px-4 py-3 text-start text-label text-muted-foreground whitespace-nowrap">
                    Time
                  </th>
                  <th className="px-4 py-3 text-start text-label text-muted-foreground whitespace-nowrap">
                    Tool
                  </th>
                  <th className="px-4 py-3 text-start text-label text-muted-foreground w-full">
                    SQL
                  </th>
                  <th className="px-4 py-3 text-start text-label text-muted-foreground whitespace-nowrap">
                    Result
                  </th>
                  {showPrincipal && (
                    <th className="px-4 py-3 text-start text-label text-muted-foreground whitespace-nowrap">
                      Principal
                    </th>
                  )}
                  <th className="px-4 py-3 text-start text-label text-muted-foreground whitespace-nowrap">
                    Client
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y-[length:var(--border-hairline)] divide-border">
                {filteredRequests.map((request) => (
                  <tr key={request.id} className="hover:bg-muted transition-colors">
                    <td className="px-4 py-2 text-caption tabular-nums text-muted-foreground whitespace-nowrap">
                      {formatDate(request.timestamp)} {formatTime(request.timestamp)}
                    </td>
                    <td className="px-4 py-2 text-sm whitespace-nowrap">
                      <Link
                        to={`/source/${request.sourceId}`}
                        className="font-mono text-caption text-primary hover:underline underline-offset-4 decoration-from-font inline-flex items-center gap-1"
                      >
                        {request.toolName}
                        {toolReadonly[request.toolName] && (
                          <LockIcon className="w-3 h-3 text-muted-foreground" />
                        )}
                      </Link>
                    </td>
                    <td className="px-4 py-0 text-code font-mono text-foreground max-w-0">
                      <RequestTextDialog title="Executed SQL" text={request.sql} className="block min-h-9 w-full truncate rounded-sm text-start underline-offset-4 hover:underline pointer-coarse:min-h-11 focus-visible:outline-2 focus-visible:outline-ring">
                        {request.sql}
                      </RequestTextDialog>
                    </td>
                    <td className="px-4 py-0 text-sm">
                      <div className="flex items-center gap-2">
                        <StatusBadge success={request.success} error={request.error} />
                        <span className="text-caption tabular-nums whitespace-nowrap text-muted-foreground">{request.durationMs}&nbsp;ms</span>
                      </div>
                    </td>
                    {showPrincipal && (
                      <td className="px-4 py-2 font-mono text-caption text-foreground">
                        {/* An ID can be 64 characters long. */}
                        <span title={request.principal} className="block max-w-40 truncate">
                          {request.principal}
                        </span>
                      </td>
                    )}
                    <td title={request.client} className="px-4 py-2 text-caption text-muted-foreground whitespace-nowrap">
                      {parseUserAgent(request.client)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </>
        )}

        {requests.length === 0 && (
          <div className="space-y-3 rounded-xl border border-border bg-card p-6 sm:p-8">
            <History aria-hidden="true" className="size-5 text-brand-accent" />
            <h2 className="text-label">No requests yet</h2>
            <p className="text-sm text-muted-foreground max-w-prose text-pretty">
              Run a tool in the workbench or through your MCP client. Its request will appear here when you return.
            </p>
            <Button variant="outline" className="min-h-11" render={<Link to="/" />}>Open workbench</Button>
          </div>
        )}
      </div>
    </div>
  );
}
