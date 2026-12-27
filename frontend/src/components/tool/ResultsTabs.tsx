import * as stylex from '@stylexjs/stylex';
import { useMemo, useRef, useState, useLayoutEffect, useCallback, useId, type KeyboardEvent } from 'react';
import { AlertCircle, Table2, ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import { ResultsTable } from './ResultsTable';
import type { ResultTab } from './types';
import { Spinner } from '../ui/spinner';
import XIcon from '../icons/XIcon';
import { card, focus, layout, text } from '../../styles';
import { colors, media, radius, size } from '../../tokens.stylex';

const styles = stylex.create({
  root: { gap: '0.75rem' },

  progress: { display: 'flex', alignItems: 'center', gap: '0.75rem' },
  progressCompact: { padding: '1rem' },
  progressAlone: { minHeight: '8rem', padding: '1.5rem' },
  progressSpinner: { flexShrink: 0, width: '1rem', height: '1rem', marginTop: '0.125rem' },
  progressText: { gap: '0.25rem' },

  empty: {
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'center',
    gap: '0.5rem',
    minHeight: '8rem',
    padding: '1.5rem',
  },
  emptyIcon: {
    width: '1.25rem',
    height: '1.25rem',
    marginBottom: '0.25rem',
    color: colors.brandAccent,
  },

  bar: {
    display: 'flex',
    alignItems: 'flex-start',
    minWidth: 0,
    borderBottomWidth: size.hairline,
    borderColor: colors.border,
  },
  // A 36px square (44px for touch), the size of every control in the bar.
  control: {
    alignItems: 'center',
    minWidth: size.target,
    minHeight: size.target,
    backgroundColor: { default: null, ':hover': colors.accent },
    touchAction: 'manipulation',
  },
  scroll: {
    display: { default: 'none', [media.sm]: 'flex' },
    flexShrink: 0,
    justifyContent: 'center',
    borderRadius: radius.md,
    color: { default: colors.mutedForeground, ':disabled': colors.disabledForeground },
    cursor: { default: null, ':disabled': 'default' },
  },
  chevron: { width: '1rem', height: '1rem' },
  list: {
    display: 'flex',
    flex: '1 1 0%',
    alignItems: 'stretch',
    minWidth: 0,
    overflowX: 'auto',
    overscrollBehaviorX: 'contain',
    scrollbarWidth: 'thin',
  },
  item: {
    display: 'flex',
    flexShrink: 0,
    alignItems: 'stretch',
    borderBottomWidth: '2px',
    borderColor: 'transparent',
  },
  itemSelected: {
    borderColor: colors.primary,
    backgroundColor: `color-mix(in oklab, ${colors.selection} 50%, transparent)`,
  },
  tab: {
    display: 'flex',
    gap: '0.5rem',
    paddingInline: '0.75rem',
    color: colors.mutedForeground,
    whiteSpace: 'nowrap',
  },
  tabSelected: { color: colors.foreground },
  failed: {
    display: 'flex',
    alignItems: 'center',
    gap: '0.25rem',
    color: colors.destructiveForeground,
  },
  small: { width: '0.875rem', height: '0.875rem' },
  close: {
    display: 'flex',
    justifyContent: 'center',
    color: { default: colors.mutedForeground, ':hover': colors.foreground },
  },
  panel: { minWidth: 0, borderRadius: radius.sm },
});

interface ResultsTabsProps {
  tabs: ResultTab[];
  activeTabId: string | null;
  onTabSelect: (id: string) => void;
  onTabClose: (id: string) => void;
  isLoading?: boolean;
  onEditQuery: () => void;
  executedLabel?: string;
}

function formatTimestamp(date: Date): string {
  return date.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function formatTabLabel(tab: ResultTab): string {
  const time = formatTimestamp(tab.timestamp);
  if (tab.statementTotal && tab.statementTotal > 1) {
    return `${time} · ${tab.statementIndex} of ${tab.statementTotal}`;
  }
  return time;
}

export function ResultsTabs({
  tabs,
  activeTabId,
  onTabSelect,
  onTabClose,
  isLoading,
  onEditQuery,
  executedLabel,
}: ResultsTabsProps) {
  const id = useId();
  const tabsContainerRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocus = useRef<string | null>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const activeTab = useMemo(
    () => tabs.find((tab) => tab.id === activeTabId),
    [tabs, activeTabId]
  );

  const updateScrollButtons = useCallback(() => {
    const container = tabsContainerRef.current;
    if (!container) return;
    setCanScrollLeft(container.scrollLeft > 1);
    setCanScrollRight(container.scrollLeft + container.clientWidth < container.scrollWidth - 1);
  }, []);

  const revealTab = useCallback((tabId: string) => {
    const container = tabsContainerRef.current;
    const item = tabRefs.current.get(tabId)?.parentElement;
    if (!container || !item) return;
    const bounds = container.getBoundingClientRect();
    const tabBounds = item.getBoundingClientRect();
    const offset = tabBounds.left < bounds.left ? tabBounds.left - bounds.left
      : tabBounds.right > bounds.right ? tabBounds.right - bounds.right : 0;
    if (offset) container.scrollLeft += offset;
  }, []);

  useLayoutEffect(() => {
    const container = tabsContainerRef.current;
    if (!container) return;
    if (pendingFocus.current) {
      tabRefs.current.get(pendingFocus.current)?.focus({ preventScroll: true });
      pendingFocus.current = null;
    }
    const update = () => {
      if (activeTabId) revealTab(activeTabId);
      updateScrollButtons();
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(container);
    return () => observer.disconnect();
  }, [activeTabId, tabs, revealTab, updateScrollButtons]);

  const closeTab = (tabId: string) => {
    const index = tabs.findIndex(tab => tab.id === tabId);
    const remaining = tabs.filter(tab => tab.id !== tabId);
    pendingFocus.current = tabId === activeTabId
      ? remaining[Math.min(index, remaining.length - 1)]?.id ?? null
      : activeTabId;
    onTabClose(tabId);
    if (!remaining.length) onEditQuery();
  };

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowRight': nextIndex = (index + 1) % tabs.length; break;
      case 'ArrowLeft': nextIndex = (index - 1 + tabs.length) % tabs.length; break;
      case 'Home': nextIndex = 0; break;
      case 'End': nextIndex = tabs.length - 1; break;
      case 'Delete':
        event.preventDefault();
        closeTab(tabs[index].id);
        return;
      default: return;
    }
    event.preventDefault();
    const nextTab = tabs[nextIndex];
    tabRefs.current.get(nextTab.id)?.focus({ preventScroll: true });
    revealTab(nextTab.id);
    onTabSelect(nextTab.id);
  };

  const scroll = (direction: 'left' | 'right') => {
    const container = tabsContainerRef.current;
    if (!container) return;
    container.scrollBy({
      left: (direction === 'left' ? -1 : 1) * container.clientWidth * 0.75,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  };

  const progress = (
    <div role="status" {...stylex.props(card.base, styles.progress, tabs.length ? styles.progressCompact : styles.progressAlone)}>
      <Spinner aria-hidden="true" role="presentation" sx={styles.progressSpinner} />
      <div {...stylex.props(layout.stack, styles.progressText)}>
        <p {...stylex.props(text.label)}>Running query…</p>
        <p {...stylex.props(text.caption, text.muted)}>
          {tabs.length ? 'Previous results remain available below.' : 'Waiting for the database to respond.'}
        </p>
      </div>
    </div>
  );

  if (tabs.length === 0) {
    return isLoading ? progress : (
      <div {...stylex.props(card.base, styles.empty)}>
        <Table2 aria-hidden="true" {...stylex.props(styles.emptyIcon)} />
        <h2 {...stylex.props(text.label)}>Results appear here</h2>
        <p {...stylex.props(text.sm, text.muted, text.prose)}>Enter a SQL statement or fill in the tool parameters, then select Run.</p>
      </div>
    );
  }

  const scrollButton = stylex.props(styles.control, styles.scroll, focus.ring, focus.inset);

  return (
    <div {...stylex.props(layout.stack, styles.root)}>
      {isLoading && progress}
      <div {...stylex.props(styles.bar)}>
        {(canScrollLeft || canScrollRight) && (
          <button type="button" onClick={() => scroll('left')} disabled={!canScrollLeft} {...scrollButton}
            aria-label="Scroll result tabs left" aria-controls={`${id}-list`}>
            <ChevronLeftIcon {...stylex.props(styles.chevron)} aria-hidden="true" />
          </button>
        )}
        <div ref={tabsContainerRef} id={`${id}-list`} role="tablist" aria-label="Query results"
          onScroll={updateScrollButtons} {...stylex.props(styles.list)}>
          {tabs.map((tab, index) => {
            const selected = tab.id === activeTabId;
            const label = `Result at ${formatTimestamp(tab.timestamp)}${tab.statementTotal && tab.statementTotal > 1 ? `, statement ${tab.statementIndex} of ${tab.statementTotal}` : ''}${tab.error ? ', failed' : ''}`;
            return (
              <div key={tab.id} role="presentation" {...stylex.props(styles.item, selected && styles.itemSelected)}>
                <button type="button" role="tab" id={`${id}-tab-${tab.id}`} aria-controls={`${id}-panel-${tab.id}`}
                  aria-selected={selected} aria-label={label} title={label} tabIndex={selected ? 0 : -1}
                  ref={node => { if (node) tabRefs.current.set(tab.id, node); else tabRefs.current.delete(tab.id); }}
                  onClick={() => onTabSelect(tab.id)} onKeyDown={event => handleTabKeyDown(event, index)}
                  onFocus={() => revealTab(tab.id)}
                  {...stylex.props(styles.control, styles.tab, selected && styles.tabSelected, text.tabular, focus.ring, focus.inset)}>
                  <span>{formatTabLabel(tab)}</span>
                  {tab.error && <span {...stylex.props(styles.failed)}><AlertCircle {...stylex.props(styles.small)} aria-hidden="true" />Failed</span>}
                </button>
                <button type="button" tabIndex={selected ? 0 : -1} onClick={() => closeTab(tab.id)}
                  aria-label={`Close ${label.toLowerCase()}`} title="Close result (Delete when tab is focused)"
                  {...stylex.props(styles.control, styles.close, focus.ring, focus.inset)}>
                  <XIcon sx={styles.small} />
                </button>
              </div>
            );
          })}
        </div>
        {(canScrollLeft || canScrollRight) && (
          <button type="button" onClick={() => scroll('right')} disabled={!canScrollRight} {...scrollButton}
            aria-label="Scroll result tabs right" aria-controls={`${id}-list`}>
            <ChevronRightIcon {...stylex.props(styles.chevron)} aria-hidden="true" />
          </button>
        )}
      </div>
      {tabs.map(tab => (
        <div key={tab.id} role="tabpanel" id={`${id}-panel-${tab.id}`} aria-labelledby={`${id}-tab-${tab.id}`}
          hidden={tab.id !== activeTabId} tabIndex={0}
          {...stylex.props(styles.panel, focus.ring, focus.offset)}>
          {tab.id === activeTabId && activeTab && (
            <ResultsTable result={activeTab.result} error={activeTab.error} onEditQuery={onEditQuery}
              executedSql={activeTab.executedSql} executionTimeMs={activeTab.executionTimeMs}
              executedLabel={executedLabel} />
          )}
        </div>
      ))}
    </div>
  );
}
