import { describe, expect, it } from 'vitest';
import { emptyTabs, resultTabLabels, resultTabsReducer, statementTabs } from '../result-tabs';

const result = { columns: [], rows: [], rowCount: 0 };

describe('result tabs', () => {
  it('keeps visible and accessible labels in sync for batches and failures', () => {
    const timestamp = new Date(2026, 0, 1, 11, 12, 13);
    const tab = { ...statementTabs([result], 'query', 1)[0], timestamp };
    expect(resultTabLabels({ ...tab, statementIndex: 2, statementTotal: 3 })).toEqual({
      title: '11:12:13 · 2 of 3', label: 'Result at 11:12:13, statement 2 of 3',
    });
    expect(resultTabLabels({ ...tab, error: 'Failed' })).toEqual({
      title: '11:12:13', label: 'Result at 11:12:13, failed',
    });
  });

  it('keeps statement order and records the batch duration only once', () => {
    const tabs = statementTabs([{ ...result, sql: 'one' }, { ...result, sql: 'two' }], 'batch', 7);
    expect(tabs).toMatchObject([
      { executedSql: 'one', statementIndex: 1, statementTotal: 2, executionTimeMs: 7 },
      { executedSql: 'two', statementIndex: 2, statementTotal: 2, executionTimeMs: undefined },
    ]);
    expect(tabs[0].id).not.toBe(tabs[1].id);
    expect(tabs[1].timestamp.getTime()).toBeGreaterThan(tabs[0].timestamp.getTime());
  });

  it('prepends new results and selects the first, including a failed run', () => {
    const tabs = statementTabs([result], 'fallback', 4);
    expect(tabs[0]).toMatchObject({ executedSql: 'fallback', statementIndex: undefined, executionTimeMs: 4 });
    const state = resultTabsReducer(emptyTabs, { type: 'add', tabs });
    const failed = { ...tabs[0], id: 'error', result: null, error: 'Failed' };
    expect(resultTabsReducer(state, { type: 'add', tabs: [failed] })).toEqual({
      tabs: [failed, ...tabs], activeTabId: 'error',
    });
  });

  it.each([
    ['a', 'a', 'b'],
    ['b', 'b', 'c'],
    ['c', 'c', 'b'],
    ['c', 'a', 'c'],
  ])('with %s active, closing %s selects %s', (active, close, expected) => {
    const tabs = ['a', 'b', 'c'].map(id => ({ ...statementTabs([result], id, 1)[0], id }));
    const state = resultTabsReducer({ tabs, activeTabId: null }, { type: 'select', id: active });
    const next = resultTabsReducer(state, { type: 'close', id: close });
    expect(next.activeTabId).toBe(expected);
    expect(next.tabs.map(tab => tab.id)).not.toContain(close);
    expect(state.tabs).toHaveLength(3);
  });

  it('clears the selection when the last tab closes', () => {
    const tabs = statementTabs([result], 'one', 1);
    const state = resultTabsReducer(emptyTabs, { type: 'add', tabs });
    expect(resultTabsReducer(state, { type: 'close', id: tabs[0].id })).toEqual(emptyTabs);
  });
});
