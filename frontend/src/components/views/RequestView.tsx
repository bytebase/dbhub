import { useEffect, useState } from 'react';
import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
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
import { card, focus, layout, text, transition } from '../../styles';
import { colors, media, radius, size } from '../../tokens.stylex';

const styles = stylex.create({
  dialog: { maxWidth: '42rem' },
  // Leaves room for the dialog's close button.
  dialogTitle: { paddingInlineEnd: '2rem', fontWeight: 600 },
  dialogText: {
    minHeight: 0,
    maxHeight: '50dvh',
    marginInline: '1.5rem',
    padding: '0.75rem',
    overflow: 'auto',
    borderWidth: '1px',
    borderColor: colors.border,
    borderRadius: radius.lg,
    backgroundColor: colors.muted,
    whiteSpace: 'pre-wrap',
  },
  dialogFooter: { alignItems: 'center' },
  action: { minHeight: size.target },
  icon: { flexShrink: 0, width: '1rem', height: '1rem' },

  errorTrigger: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: size.target,
    minHeight: size.target,
    borderRadius: radius.md,
    backgroundColor: {
      default: null,
      ':hover': `color-mix(in oklab, ${colors.destructive} 10%, transparent)`,
    },
    color: colors.destructiveForeground,
  },
  succeeded: { color: colors.successForeground },
  failed: { color: colors.destructiveForeground },

  sections: { gap: '1.5rem' },
  title: { marginBottom: '0.5rem', color: colors.foreground },
  filters: { display: 'flex', flexWrap: 'wrap', gap: '0.5rem' },
  filter: {
    minHeight: size.target,
    paddingInline: '0.75rem',
    paddingBlock: '0.25rem',
    borderRadius: radius.md,
    whiteSpace: 'nowrap',
  },
  filterWithLogo: { display: 'flex', alignItems: 'center', gap: '0.375rem' },
  filterOn: { backgroundColor: colors.primary, color: colors.primaryForeground },
  filterOff: {
    backgroundColor: { default: colors.muted, ':hover': colors.accent },
    color: { default: colors.mutedForeground, ':hover': colors.foreground },
  },
  filterLogo: { width: '1rem', height: '1rem' },

  tableScroll: { overflowX: 'auto' },
  table: { width: '100%' },
  headRow: {
    borderBottomWidth: size.hairline,
    borderColor: colors.border,
    backgroundColor: colors.muted,
  },
  columnHeader: { paddingInline: '1rem', paddingBlock: '0.75rem', textAlign: 'start' },
  nowrap: { whiteSpace: 'nowrap' },
  // Takes the width the other columns leave.
  sqlHeader: { width: '100%' },
  row: {
    borderBottomWidth: { default: size.hairline, ':last-child': 0 },
    borderColor: colors.border,
    backgroundColor: { default: null, ':hover': colors.muted },
  },
  cell: { paddingInline: '1rem', paddingBlock: '0.5rem' },
  // The cell's control is as tall as the row, so the cell adds no padding.
  controlCell: { paddingInline: '1rem', paddingBlock: 0 },
  toolLink: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.25rem',
    color: colors.primary,
    textDecorationLine: { default: null, ':hover': 'underline' },
    textDecorationThickness: 'from-font',
    textUnderlineOffset: '4px',
  },
  toolLock: { width: '0.75rem', height: '0.75rem', color: colors.mutedForeground },
  // `max-width: 0` lets the SQL column shrink below its content and truncate.
  sqlCell: { maxWidth: 0, color: colors.foreground },
  sqlTrigger: {
    display: 'block',
    width: '100%',
    minHeight: size.target,
    borderRadius: radius.sm,
    textAlign: 'start',
    textDecorationLine: { default: null, ':hover': 'underline' },
    textUnderlineOffset: '4px',
  },
  result: { display: 'flex', alignItems: 'center', gap: '0.5rem' },
  principalCell: { color: colors.foreground },
  principal: { display: 'block', maxWidth: '10rem' },

  empty: { gap: '0.75rem', padding: { default: '1.5rem', [media.sm]: '2rem' } },
  emptyIcon: { width: '1.25rem', height: '1.25rem', color: colors.brandAccent },
  emptyAction: { minHeight: '2.75rem' },
});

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

function RequestTextDialog({ title, content, children, sx }: {
  title: string;
  content: string;
  children: React.ReactNode;
  sx: StyleXStyles;
}) {
  const [copyStatus, setCopyStatus] = useState('');
  return (
    <Dialog onOpenChange={() => setCopyStatus('')}>
      <DialogTrigger aria-label={`View ${title.toLowerCase()}`} {...stylex.props(sx, focus.ring)}>
        {children}
      </DialogTrigger>
      <DialogPopup sx={styles.dialog}>
        <DialogHeader>
          <DialogTitle sx={styles.dialogTitle}>{title}</DialogTitle>
          <DialogDescription>Select text or copy the full value.</DialogDescription>
        </DialogHeader>
        <pre tabIndex={0} {...stylex.props(styles.dialogText, text.code, text.mono, text.anywhere, focus.ring)}>
          {content}
        </pre>
        <DialogFooter variant="bare" sx={styles.dialogFooter}>
          <p role="status" {...stylex.props(text.caption, text.muted)}>{copyStatus}</p>
          <Button variant="outline" sx={styles.action} onClick={async () => {
            try {
              await navigator.clipboard.writeText(content);
              setCopyStatus('Copied');
            } catch {
              setCopyStatus('Could not copy. Select the text and copy it manually.');
            }
          }}>
            {copyStatus === 'Copied' ? <Check {...stylex.props(styles.icon)} /> : <Copy {...stylex.props(styles.icon)} />}
            Copy
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function StatusBadge({ success, error }: { success: boolean; error?: string }) {
  const icon = (
    <svg aria-hidden="true" {...stylex.props(styles.icon)} fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={success ? 'M5 13l4 4L19 7' : 'M6 18L18 6M6 6l12 12'} />
    </svg>
  );
  if (!success && error) {
    return (
      <RequestTextDialog title="Request error" content={error} sx={styles.errorTrigger}>
        {icon}
      </RequestTextDialog>
    );
  }
  return <span role="img" aria-label={success ? 'Succeeded' : 'Failed'} {...stylex.props(success ? styles.succeeded : styles.failed)}>{icon}</span>;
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

  const filter = [styles.filter, text.label, text.tabular, transition.colors, focus.ring, focus.offset];
  const columnHeader = [styles.columnHeader, text.label, text.muted];

  return (
    <div {...stylex.props(layout.page, layout.wide)}>
      <div {...stylex.props(layout.stack, styles.sections)}>
        <div>
          <h1 {...stylex.props(text.page, styles.title)}>Recent requests</h1>
          <p {...stylex.props(text.body, text.muted, text.prose, text.pretty)}>
            Up to 100 requests per source
          </p>
        </div>

        {requests.length > 0 && (
          <>
            <div {...stylex.props(styles.filters)}>
              <button
                aria-pressed={selectedSource === null}
                onClick={() => setSelectedSource(null)}
                {...stylex.props(filter, selectedSource === null ? styles.filterOn : styles.filterOff)}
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
                    {...stylex.props(filter, styles.filterWithLogo, selectedSource === sourceId ? styles.filterOn : styles.filterOff)}
                  >
                    {dbType && (
                      <img
                        src={DB_LOGOS[dbType]}
                        alt={`${dbType} logo`}
                        {...stylex.props(styles.filterLogo)}
                      />
                    )}
                    {sourceId} ({count})
                  </button>
                );
              })}
            </div>
            <div {...stylex.props(card.base, styles.tableScroll)}>
              <table {...stylex.props(styles.table)}>
              <thead>
                <tr {...stylex.props(styles.headRow)}>
                  <th {...stylex.props(columnHeader, styles.nowrap)}>
                    Time
                  </th>
                  <th {...stylex.props(columnHeader, styles.nowrap)}>
                    Tool
                  </th>
                  <th {...stylex.props(columnHeader, styles.sqlHeader)}>
                    SQL
                  </th>
                  <th {...stylex.props(columnHeader, styles.nowrap)}>
                    Result
                  </th>
                  {showPrincipal && (
                    <th {...stylex.props(columnHeader, styles.nowrap)}>
                      Principal
                    </th>
                  )}
                  <th {...stylex.props(columnHeader, styles.nowrap)}>
                    Client
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredRequests.map((request) => (
                  <tr key={request.id} {...stylex.props(styles.row, transition.colors)}>
                    <td {...stylex.props(styles.cell, styles.nowrap, text.caption, text.tabular, text.muted)}>
                      {formatDate(request.timestamp)} {formatTime(request.timestamp)}
                    </td>
                    <td {...stylex.props(styles.cell, styles.nowrap, text.sm)}>
                      <Link
                        to={`/source/${request.sourceId}`}
                        {...stylex.props(styles.toolLink, text.caption, text.mono)}
                      >
                        {request.toolName}
                        {toolReadonly[request.toolName] && (
                          <LockIcon sx={styles.toolLock} />
                        )}
                      </Link>
                    </td>
                    <td {...stylex.props(styles.controlCell, styles.sqlCell, text.code, text.mono)}>
                      <RequestTextDialog title="Executed SQL" content={request.sql} sx={[styles.sqlTrigger, text.truncate]}>
                        {request.sql}
                      </RequestTextDialog>
                    </td>
                    <td {...stylex.props(styles.controlCell, text.sm)}>
                      <div {...stylex.props(styles.result)}>
                        <StatusBadge success={request.success} error={request.error} />
                        <span {...stylex.props(styles.nowrap, text.caption, text.tabular, text.muted)}>{request.durationMs}&nbsp;ms</span>
                      </div>
                    </td>
                    {showPrincipal && (
                      <td {...stylex.props(styles.cell, styles.principalCell, text.caption, text.mono)}>
                        {/* An ID can be 64 characters long. */}
                        <span title={request.principal} {...stylex.props(styles.principal, text.truncate)}>
                          {request.principal}
                        </span>
                      </td>
                    )}
                    <td title={request.client} {...stylex.props(styles.cell, styles.nowrap, text.caption, text.muted)}>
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
          <div {...stylex.props(card.base, layout.stack, styles.empty)}>
            <History aria-hidden="true" {...stylex.props(styles.emptyIcon)} />
            <h2 {...stylex.props(text.label)}>No requests yet</h2>
            <p {...stylex.props(text.sm, text.muted, text.prose, text.pretty)}>
              Run a tool in the workbench or through your MCP client. Its request will appear here when you return.
            </p>
            <Button variant="outline" sx={[styles.emptyAction, layout.start]} render={<Link to="/" />}>Open workbench</Button>
          </div>
        )}
      </div>
    </div>
  );
}
