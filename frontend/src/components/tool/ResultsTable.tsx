import * as stylex from '@stylexjs/stylex';
import { useRef, useState, useMemo, useCallback, useId, useLayoutEffect } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AlertCircle, CheckCircle2, ChevronDown, X } from 'lucide-react';
import type { QueryResult } from '../../api/tools';
import { Button } from '../ui/button';
import { Dialog, DialogTrigger, DialogPopup, DialogTitle, DialogDescription, DialogClose } from '../ui/dialog';
import { a11y, card, focus, layout, text } from '../../styles';
import { colors, font, media, radius, size } from '../../tokens.stylex';

const styles = stylex.create({
  root: { gap: '0.75rem' },
  match: { backgroundColor: colors.selection, color: colors.foreground },

  sqlToggle: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    minHeight: size.target,
    borderRadius: radius.sm,
    color: { default: colors.mutedForeground, ':hover': colors.foreground },
    touchAction: 'manipulation',
  },
  chevron: { width: '0.875rem', height: '0.875rem' },
  chevronCollapsed: { rotate: '-90deg' },
  sql: {
    maxHeight: '10rem',
    padding: '0.75rem',
    overflow: 'auto',
    borderWidth: '1px',
    borderColor: colors.border,
    borderRadius: radius.lg,
    backgroundColor: colors.muted,
  },
  preformatted: { whiteSpace: 'pre-wrap' },

  // No rows to show: the statement failed, or it returned none.
  outcome: { gap: '1rem' },
  outcomeMessage: { display: 'flex', alignItems: 'flex-start', gap: '0.75rem' },
  outcomeIcon: { flexShrink: 0, width: '1.25rem', height: '1.25rem', marginTop: '0.125rem' },
  failed: { color: colors.destructiveForeground },
  completed: { color: colors.successForeground },
  outcomeText: { gap: '0.5rem', minWidth: 0 },
  outcomeMeta: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: '1rem' },
  action: { minHeight: size.target },

  toolbar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
    gap: '0.75rem',
  },
  filter: { width: { default: '100%', [media.sm]: '16rem' } },
  filterInput: {
    width: '100%',
    minHeight: size.target,
    paddingInline: '0.75rem',
    borderWidth: '1px',
    borderColor: { default: colors.input, ':focus-visible': colors.ring },
    borderRadius: radius.lg,
    outlineStyle: { default: null, ':focus-visible': 'solid' },
    outlineWidth: { default: null, ':focus-visible': '1px' },
    outlineColor: { default: null, ':focus-visible': colors.ring },
    outlineOffset: { default: null, ':focus-visible': 0 },
    backgroundColor: colors.card,
    color: colors.foreground,
    '::placeholder': { color: colors.mutedForeground },
  },
  summary: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: '1rem',
    rowGap: '0.25rem',
    minHeight: size.target,
  },
  nowrap: { whiteSpace: 'nowrap' },

  // The table is a grid, so the virtualized rows can be positioned absolutely
  // and still share the header's column tracks.
  scroller: {
    maxHeight: 'min(28rem, 60dvh)',
    overflow: 'auto',
    borderWidth: '1px',
    borderColor: colors.border,
    borderRadius: radius.lg,
    backgroundColor: colors.card,
    isolation: 'isolate',
  },
  table: {
    display: 'grid',
    width: '100%',
    borderCollapse: 'separate',
    borderSpacing: 0,
  },
  head: {
    position: 'sticky',
    top: 0,
    zIndex: 20,
    display: 'grid',
    backgroundColor: colors.muted,
  },
  headRow: { display: 'grid', borderBottomWidth: size.hairline, borderColor: colors.border },
  body: { position: 'relative', display: 'grid' },
  row: {
    position: 'absolute',
    display: 'grid',
    width: '100%',
    borderBottomWidth: { default: size.hairline, ':last-child': 0 },
    borderColor: colors.borderSubtle,
    backgroundColor: { default: null, ':hover': colors.muted },
  },
  // The row-number column stays put while the columns scroll under it.
  rowNumber: {
    position: 'sticky',
    insetInlineStart: 0,
    zIndex: 10,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'flex-end',
    minHeight: size.target,
    paddingInline: '0.75rem',
    borderInlineEndWidth: size.hairline,
    borderColor: colors.border,
    fontWeight: 400,
  },
  rowNumberHead: { backgroundColor: colors.muted },
  rowNumberBody: {
    backgroundColor: {
      default: colors.card,
      [stylex.when.ancestor(':hover')]: colors.muted,
    },
  },
  divided: {
    minWidth: 0,
    borderInlineEndWidth: { default: size.hairline, ':last-child': 0 },
    borderColor: colors.borderSubtle,
  },
  columnHeader: {
    display: 'flex',
    alignItems: 'center',
    minHeight: size.target,
    paddingInline: '0.75rem',
    paddingBlock: '0.375rem',
    fontFamily: font.sans,
    textAlign: 'start',
  },
  numeric: { justifyContent: 'flex-end', textAlign: 'end' },
  cell: {
    display: 'block',
    width: '100%',
    minHeight: size.target,
    paddingInline: '0.75rem',
    paddingBlock: '0.375rem',
    backgroundColor: { default: null, ':hover': colors.accent },
    textAlign: 'start',
    cursor: 'pointer',
    touchAction: 'manipulation',
  },
  cellNumeric: { textAlign: 'end', fontVariantNumeric: 'tabular-nums' },
  noMatch: { gap: '0.5rem', padding: '1.5rem', textAlign: 'center' },
  clear: { alignSelf: 'center', minHeight: size.target },

  dialog: { maxWidth: '42rem' },
  dialogHeader: {
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: '1rem',
    padding: '1rem',
    borderBottomWidth: size.hairline,
    borderColor: colors.border,
  },
  dialogHeading: { gap: '0.25rem', minWidth: 0 },
  dialogTitle: { fontWeight: 600 },
  dialogDescription: { color: 'inherit' },
  dialogClose: { minWidth: '2.75rem', minHeight: size.target },
  dialogValue: { maxHeight: '50dvh', padding: '1rem', overflow: 'auto' },
  dialogFooter: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '0.75rem',
    padding: '1rem',
    borderTopWidth: size.hairline,
    borderColor: colors.border,
  },
});

// Values known only at render time: column tracks and virtual row positions.
const dynamic = stylex.create({
  minWidth: (minWidth: string) => ({ minWidth }),
  columns: (gridTemplateColumns: string) => ({ gridTemplateColumns }),
  height: (height: number) => ({ height }),
  offset: (y: number) => ({ transform: `translateY(${y}px)` }),
});

interface ResultsTableProps {
  result: QueryResult | null;
  error: string | null;
  onEditQuery: () => void;
  executedSql?: string;
  executionTimeMs?: number;
  executedLabel?: string;
}

const ROW_HEIGHT = 36;

function formatExecutionTime(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

function formatValue(value: unknown, pretty = false): string {
  if (value === null) return 'NULL';
  if (typeof value === 'object') return JSON.stringify(value, null, pretty ? 2 : undefined);
  return String(value);
}

function highlightText(text: string, searchTerm: string): React.ReactNode {
  if (!searchTerm) return text;
  const lowerText = text.toLowerCase();
  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let index = lowerText.indexOf(searchTerm);
  while (index !== -1) {
    if (index > lastIndex) parts.push(text.substring(lastIndex, index));
    parts.push(
      <mark key={index} {...stylex.props(styles.match)}>
        {text.substring(index, index + searchTerm.length)}
      </mark>
    );
    lastIndex = index + searchTerm.length;
    index = lowerText.indexOf(searchTerm, lastIndex);
  }
  if (lastIndex < text.length) parts.push(text.substring(lastIndex));
  return parts;
}

export function ResultsTable({ result, error, onEditQuery, executedSql, executionTimeMs, executedLabel = 'executed SQL' }: ResultsTableProps) {
  const parentRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLTableSectionElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const filterId = useId();
  const hintId = useId();
  const sqlId = useId();
  const [sqlExpanded, setSqlExpanded] = useState(Boolean(error));
  const [headerHeight, setHeaderHeight] = useState(ROW_HEIGHT + 1);
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCell, setSelectedCell] = useState<{ column: string; row: number; value: unknown } | null>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>('idle');
  const query = searchTerm.trim().toLowerCase();

  const columns = useMemo(() => result?.columns.map((name, index) => {
    const values = result.rows.map((row) => row[index]).filter((value) => value !== null && value !== undefined);
    return {
      name,
      numeric: values.length > 0 && values.every((value) => typeof value === 'number'),
      width: Math.min(32, Math.max(12, name.length + 4, ...values.slice(0, 100).map((value) => formatValue(value).length + 4))),
    };
  }) ?? [], [result]);

  const filteredRows = useMemo(() => result?.rows
    .map((values, index) => ({ values, index }))
    .filter(({ values }) => !query || values.some((cell) => formatValue(cell).toLowerCase().includes(query))) ?? [], [result, query]);

  const getItemKey = useCallback((index: number) => filteredRows[index].index, [filteredRows]);

  const rowVirtualizer = useVirtualizer({
    count: filteredRows.length,
    getScrollElement: () => parentRef.current,
    getItemKey,
    estimateSize: () => ROW_HEIGHT + 1,
    measureElement: (element) => element.getBoundingClientRect().height,
    scrollMargin: headerHeight,
    overscan: 10,
  });

  useLayoutEffect(() => {
    const header = headerRef.current;
    if (!header) return;
    const observer = new ResizeObserver(() => setHeaderHeight(header.getBoundingClientRect().height));
    observer.observe(header);
    return () => observer.disconnect();
  }, [result, error]);

  const clearFilter = () => {
    setSearchTerm('');
    parentRef.current?.scrollTo({ top: 0, left: 0 });
    filterRef.current?.focus();
  };

  const copyValue = async () => {
    if (!selectedCell) return;
    try {
      await navigator.clipboard.writeText(formatValue(selectedCell.value, true));
      setCopyState('copied');
    } catch {
      setCopyState('error');
    }
  };

  const sqlToggle = executedSql ? (
    <button type="button" aria-expanded={sqlExpanded} aria-controls={sqlId}
      onClick={() => setSqlExpanded(expanded => !expanded)}
      {...stylex.props(styles.sqlToggle, text.caption, focus.ring)}>
      <ChevronDown aria-hidden="true" {...stylex.props(styles.chevron, !sqlExpanded && styles.chevronCollapsed)} />
      {sqlExpanded ? `Hide ${executedLabel}` : `View ${executedLabel}`}
    </button>
  ) : null;
  const sqlPanel = executedSql ? (
    <pre id={sqlId} hidden={!sqlExpanded} aria-label={executedLabel} tabIndex={0}
      {...stylex.props(styles.sql, styles.preformatted, text.code, text.mono, text.anywhere, focus.ring)}>{executedSql}</pre>
  ) : null;

  if (!result && !error) return null;

  if (error || !result || result.rows.length === 0) {
    return (
      <div {...stylex.props(card.base, card.padded, layout.stack, styles.outcome)}>
        <div role={error ? 'alert' : 'status'} {...stylex.props(styles.outcomeMessage)}>
          {error ? <AlertCircle {...stylex.props(styles.outcomeIcon, styles.failed)} aria-hidden="true" />
            : <CheckCircle2 {...stylex.props(styles.outcomeIcon, styles.completed)} aria-hidden="true" />}
          <div {...stylex.props(layout.stack, styles.outcomeText)}>
            <h3 {...stylex.props(text.label)}>{error ? 'Query failed' : 'Query completed'}</h3>
            <p {...stylex.props(text.sm, text.anywhere, styles.preformatted)}>
              {error || (result && result.rowCount > 0
                ? `${result.rowCount} row${result.rowCount === 1 ? '' : 's'} affected.`
                : 'No rows returned.')}
            </p>
            {error && <p {...stylex.props(text.caption, text.muted)}>Review the statement and parameters before running it again.</p>}
          </div>
        </div>
        <div {...stylex.props(styles.outcomeMeta, text.caption, text.tabular, text.muted)}>
          {executionTimeMs !== undefined && <span>{formatExecutionTime(executionTimeMs)}</span>}
          {sqlToggle}
        </div>
        {sqlPanel}
        {error && <Button variant="outline" sx={[styles.action, layout.start]} onClick={onEditQuery}>Edit query</Button>}
      </div>
    );
  }

  const gridTemplateColumns = `3.5rem ${columns.map((column) => `minmax(${column.width}ch, 1fr)`).join(' ')}`;
  const minWidth = `calc(3.5rem + ${columns.reduce((sum, column) => sum + column.width, 0)}ch)`;

  return (
    <Dialog onOpenChange={() => setCopyState('idle')}>
      <div {...stylex.props(layout.stack, styles.root)}>
        <div {...stylex.props(styles.toolbar)}>
          <div {...stylex.props(styles.filter)}>
            <label htmlFor={filterId} {...stylex.props(a11y.srOnly)}>Filter results</label>
            <input
              ref={filterRef}
              id={filterId}
              type="search"
              placeholder="Filter results…"
              value={searchTerm}
              onChange={(event) => {
                setSearchTerm(event.target.value);
                parentRef.current?.scrollTo({ top: 0, left: 0 });
              }}
              {...stylex.props(styles.filterInput, text.control)}
            />
          </div>
          <div {...stylex.props(styles.summary, text.caption, text.tabular, text.muted)}>
            <span role="status">
              {query ? `${filteredRows.length} of ${result.rowCount}` : result.rowCount} {result.rowCount === 1 ? 'row' : 'rows'}
              {result.truncated ? ' (truncated)' : ''}
            </span>
            {executionTimeMs !== undefined && <span {...stylex.props(styles.nowrap)}>{formatExecutionTime(executionTimeMs)}</span>}
            {sqlToggle}
          </div>
        </div>

        {sqlPanel}
        {result.note && <p {...stylex.props(text.caption, text.muted, text.prose, text.pretty)}>{result.note}</p>}

        <div ref={parentRef} role="region" aria-label="Query results" tabIndex={0} aria-describedby={hintId}
          {...stylex.props(styles.scroller, focus.ring, focus.offset)}>
          <table aria-label="Query result data" aria-rowcount={filteredRows.length + 1} aria-colcount={columns.length + 1}
            {...stylex.props(styles.table, text.code, text.mono, dynamic.minWidth(minWidth))}>
            <thead ref={headerRef} {...stylex.props(styles.head)}>
              <tr {...stylex.props(styles.headRow, dynamic.columns(gridTemplateColumns))}>
                <th scope="col" {...stylex.props(styles.rowNumber, styles.rowNumberHead, text.caption, text.muted)}><span aria-hidden="true">#</span><span {...stylex.props(a11y.srOnly)}>Row</span></th>
                {columns.map((column, index) => (
                  <th key={index} scope="col" title={column.name}
                    {...stylex.props(styles.divided, styles.columnHeader, text.label, column.numeric && styles.numeric)}>
                    <span {...stylex.props(text.truncate)}>{column.name}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody {...stylex.props(styles.body, dynamic.height(rowVirtualizer.getTotalSize()))}>
              {rowVirtualizer.getVirtualItems().map((virtualRow) => {
                const row = filteredRows[virtualRow.index];
                return (
                  <tr key={virtualRow.key} data-index={virtualRow.index} aria-rowindex={virtualRow.index + 2} ref={rowVirtualizer.measureElement}
                    {...stylex.props(stylex.defaultMarker(), styles.row, dynamic.columns(gridTemplateColumns), dynamic.offset(virtualRow.start - headerHeight))}>
                    <th scope="row" {...stylex.props(styles.rowNumber, styles.rowNumberBody, text.caption, text.tabular, text.muted)}>{row.index + 1}</th>
                    {columns.map((column, cellIndex) => {
                      const cell = row.values[cellIndex];
                      const value = formatValue(cell);
                      return (
                        <td key={cellIndex} {...stylex.props(styles.divided)}>
                          <DialogTrigger
                            render={<button type="button" />}
                            onClick={() => setSelectedCell({ column: column.name, row: row.index + 1, value: cell })}
                            title={`View ${column.name}, row ${row.index + 1}`}
                            {...stylex.props(styles.cell, text.truncate, column.numeric && styles.cellNumeric, (cell === null || cell === '') && text.muted, focus.ring, focus.inset)}>
                            {cell === '' ? <span {...stylex.props(text.caption)}>Empty string</span> : highlightText(value, query)}
                          </DialogTrigger>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
          </table>
          {filteredRows.length === 0 && (
            <div {...stylex.props(layout.stack, styles.noMatch)}>
              <p {...stylex.props(text.label)}>No matching rows</p>
              <p {...stylex.props(text.sm, text.muted)}>Try a different search or clear the filter.</p>
              <Button variant="outline" sx={styles.clear} onClick={clearFilter}>Clear filter</Button>
            </div>
          )}
        </div>
        <p id={hintId} {...stylex.props(text.caption, text.muted)}>Select a cell to view and copy its full value.</p>
      </div>
      <DialogPopup showCloseButton={false} bottomStickOnMobile={false} sx={styles.dialog}>
        <div {...stylex.props(styles.dialogHeader)}>
          <div {...stylex.props(layout.stack, styles.dialogHeading)}>
            <DialogTitle sx={styles.dialogTitle}>Cell value</DialogTitle>
            <DialogDescription sx={[text.mono, text.anywhere, styles.dialogDescription]}>Row {selectedCell?.row} · {selectedCell?.column}</DialogDescription>
          </div>
          <DialogClose render={<Button variant="ghost" size="icon-xl" sx={styles.dialogClose} aria-label="Close cell value" />}><X aria-hidden="true" /></DialogClose>
        </div>
        <div tabIndex={0} role="region" aria-label="Full cell value" {...stylex.props(styles.dialogValue, focus.ring, focus.inset)}>
          <pre {...stylex.props(styles.preformatted, text.code, text.mono, text.anywhere)}>{selectedCell?.value === '' ? 'Empty string (0 characters)' : selectedCell && formatValue(selectedCell.value, true)}</pre>
        </div>
        <div {...stylex.props(styles.dialogFooter)}>
          <span role="status" {...stylex.props(text.caption, text.muted)}>{copyState === 'copied' ? 'Copied to clipboard' : copyState === 'error' ? 'Could not copy. Select the value and copy it manually.' : ''}</span>
          <Button variant="outline" sx={styles.action} onClick={copyValue}>Copy value</Button>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
