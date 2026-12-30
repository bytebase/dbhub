import type { QueryResult } from '../api/tools';
import type { ResultTab } from '../components/tool/types';
import { generateId } from './utils';

const timeFormat = new Intl.DateTimeFormat('en-US', {
  hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit',
});

export function resultTabLabels(tab: ResultTab) {
  const time = timeFormat.format(tab.timestamp);
  const position = tab.statementTotal && tab.statementTotal > 1 ? `${tab.statementIndex} of ${tab.statementTotal}` : '';
  return {
    title: position ? `${time} · ${position}` : time,
    label: `Result at ${time}${position ? `, statement ${position}` : ''}${tab.error ? ', failed' : ''}`,
  };
}

interface TabState {
  tabs: ResultTab[];
  activeTabId: string | null;
}

type TabAction =
  | { type: 'add'; tabs: ResultTab[] }
  | { type: 'select' | 'close'; id: string };

export const emptyTabs: TabState = { tabs: [], activeTabId: null };

export function resultTabsReducer(state: TabState, action: TabAction): TabState {
  switch (action.type) {
    case 'add':
      return { tabs: [...action.tabs, ...state.tabs], activeTabId: action.tabs[0]?.id ?? null };
    case 'select':
      return { ...state, activeTabId: action.id };
    case 'close': {
      const index = state.tabs.findIndex(tab => tab.id === action.id);
      if (index < 0) return state;
      const tabs = state.tabs.filter(tab => tab.id !== action.id);
      // Prefer the tab to the right, falling back to the previous one at the end.
      const activeTabId = state.activeTabId === action.id
        ? (tabs[index] ?? tabs[index - 1])?.id ?? null
        : state.activeTabId;
      return { tabs, activeTabId };
    }
  }
}

// Generate IDs and timestamps before dispatch so replaying the reducer is deterministic.
export function statementTabs(results: QueryResult[], sql: string, duration: number): ResultTab[] {
  const timestamp = Date.now();
  const batch = results.length > 1;
  return results.map((result, index) => ({
    id: generateId(),
    timestamp: new Date(timestamp + index),
    result,
    error: null,
    executedSql: result.sql ?? sql,
    executionTimeMs: index === 0 ? duration : undefined,
    statementIndex: batch ? index + 1 : undefined,
    statementTotal: batch ? results.length : undefined,
  }));
}
