import { Suspense, useEffect, useReducer, useState, useCallback, useMemo, useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { Navigate } from 'react-router-dom';
import { useSourceParams } from '../../lib/routes';
import { useSource } from '../../hooks/use-page-data';
import type { DatabaseType, Tool } from '../../types/datasource';
import { executeTool } from '../../api/tools';
import { useToolUrlState } from '../../hooks/use-tool-url-state';
import {
  buildSearchObjectsArgs,
  formatSearchObjectsCall,
  validateSearchObjects,
  type SearchObjectsErrors,
  type SearchObjectsValues,
} from '../../lib/search-objects';
import { buildSqlPreview } from '../../lib/sql-preview';
import { generateId } from '../../lib/utils';
import { SqlEditor, ParameterForm, SearchObjectsForm, RunButton, ResultsTabs, type ResultTab, type SqlEditorHandle } from '../tool';
import { parameterInputName, parseParameterValues, validateParameterInput } from '../../lib/tool-parameters';
import { emptyTabs, resultTabsReducer, statementTabs } from '../../lib/result-tabs';
import { Button } from '../ui/button';
import { useClipboard } from '../../hooks/use-clipboard';
import { PageLoading, PageLoadError } from '../WorkbenchState';
import { Lock, PencilLine } from 'lucide-react';
import CopyIcon from '../icons/CopyIcon';
import CheckIcon from '../icons/CheckIcon';
import { a11y, card, layout, text } from '../../styles';
import { colors, radius, size } from '../../tokens.stylex';

const styles = stylex.create({
  sections: { gap: '1.5rem' },
  placeholderSections: { gap: '1rem' },
  header: { gap: '0.5rem' },
  heading: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    columnGap: '0.75rem',
    rowGap: '0.5rem',
  },
  title: { minWidth: 0, color: colors.foreground },
  preLine: { whiteSpace: 'pre-line' },
  placeholder: {
    padding: '2rem',
    borderWidth: '1px',
    borderColor: colors.border,
    borderRadius: radius.lg,
    backgroundColor: colors.card,
    textAlign: 'center',
  },

  form: { gap: '1rem' },
  section: { gap: '0.5rem' },
  sectionTitle: { color: colors.foreground },
  editorHeader: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
  copy: { minWidth: '5rem', minHeight: size.target },
  copyColor: { color: colors.mutedForeground },
  error: { color: colors.destructiveForeground },
  run: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.75rem' },
  completed: { display: 'flex', alignItems: 'center', gap: '0.375rem' },
  completedIcon: { color: colors.successForeground },

  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.375rem',
    paddingInline: '0.625rem',
    paddingBlock: '0.125rem',
    borderRadius: '9999px',
    fontWeight: 500,
    whiteSpace: 'nowrap',
  },
  readOnly: { backgroundColor: colors.muted, color: colors.mutedForeground },
  writable: {
    backgroundColor: `color-mix(in oklab, ${colors.warning} 10%, transparent)`,
    color: colors.warningForeground,
  },
  badgeIcon: { flexShrink: 0, width: '0.75rem', height: '0.75rem' },
});

export default function ToolDetailView() {
  const { sourceId, toolName } = useSourceParams();
  const { data: source, isLoading, error, retry } = useSource(toolName ? sourceId : undefined, toolName);

  if (!sourceId || !toolName) {
    return <Navigate to="/" replace />;
  }

  if (isLoading) return <PageLoading label="Loading tool details…" />;

  if (error) {
    if (error.status === 404) return <Navigate to="/404" replace />;
    return <PageLoadError title="Could not load this tool" message={error.message} onRetry={retry} />;
  }

  const tool = source?.tools.find(t => t.name === toolName);
  if (!source || !tool) return <Navigate to="/404" replace />;

  const command = tool.kind === 'execute_command';
  return (
    <div {...stylex.props(layout.page, layout.narrow)}>
      <div {...stylex.props(layout.stack, command ? styles.placeholderSections : styles.sections)}>
        <div {...stylex.props(layout.stack, styles.header)}>
          <div {...stylex.props(styles.heading)}>
            <h1 {...stylex.props(text.page, text.anywhere, styles.title)}>{tool.name}</h1>
            <ToolAccessBadge readonly={tool.readonly} />
          </div>
          <p {...stylex.props(text.body, text.muted, text.prose, text.pretty, text.anywhere, command && styles.preLine)}>{tool.description}</p>
        </div>
        {command ? (
          <div {...stylex.props(styles.placeholder)}>
            <p {...stylex.props(text.muted)}>Interactive UI for this tool is coming soon.</p>
          </div>
        ) : (
          <Suspense fallback={<div role="status" {...stylex.props(text.muted)}>Loading SQL editor…</div>}>
            <ToolRunner key={JSON.stringify([sourceId, toolName])} tool={tool} database={source.type} />
          </Suspense>
        )}
      </div>
    </div>
  );
}

// Pending runs can only update the runner that started them. Query string edits keep it mounted.
function ToolRunner({ tool, database }: { tool: Tool; database: DatabaseType }) {
  const sqlEditorRef = useRef<SqlEditorHandle>(null);
  const [searchErrors, setSearchErrors] = useState<SearchObjectsErrors>({});
  const [{ tabs, activeTabId }, dispatch] = useReducer(resultTabsReducer, emptyTabs);
  const [status, setStatus] = useState<'idle' | 'running' | 'completed'>('idle');
  const isRunning = status === 'running';
  const { copy, copied, failed: copyFailed, reset: resetCopy } = useClipboard(2000);
  const [sqlError, setSqlError] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  // A shortcut and a submit can arrive before the button renders as disabled.
  const runningRef = useRef(false);

  useEffect(() => {
    if (status !== 'completed') return;
    const timer = setTimeout(() => setStatus('idle'), 2500);
    return () => clearTimeout(timer);
  }, [status]);

  const toolType = tool.kind;
  const takesSql = toolType === 'execute_sql' || toolType === 'explain_sql';
  // DBHub fills these in from the principal making the call. The Workbench is
  // for operators, who are none, so it shows such a tool and cannot run it.
  const boundParameters = tool.parameters.filter(parameter => parameter.from);
  const needsPrincipal = boundParameters.length > 0;

  const resetFeedback = useCallback(() => {
    setSearchErrors({});
    setSqlError('');
    resetCopy();
  }, [resetCopy]);
  const { sql, params, searchValues, updateInputs } = useToolUrlState(tool, resetFeedback);

  const customCall = useMemo(() => {
    if (tool.kind !== 'custom' || needsPrincipal) return;
    const args = parseParameterValues(tool.parameters, params);
    return { args, executedSql: buildSqlPreview(tool, args, database) };
  }, [needsPrincipal, params, tool, database]);
  // Bound statements stay as configured. URL values cannot stand in for the principal.
  const editorSql = takesSql ? sql : customCall?.executedSql ?? tool.statement ?? '';

  const handleSearchChange = useCallback((nextValues: SearchObjectsValues) => {
    updateInputs({ searchValues: nextValues });
    setSearchErrors((prev) => (Object.keys(prev).length > 0 ? validateSearchObjects(nextValues) : prev));
  }, [updateInputs]);

  const prepareRun = useCallback(() => {
    if (needsPrincipal) return;

    if (toolType === 'search_objects') {
      const nextErrors = validateSearchObjects(searchValues);
      if (Object.keys(nextErrors).length > 0) {
        setSearchErrors(nextErrors);
        const firstInvalidField = nextErrors.schema ? 'schema' : 'limit';
        const input = formRef.current?.elements.namedItem(firstInvalidField);
        if (input instanceof HTMLElement) input.focus();
        return;
      }
      setSearchErrors({});
      const args = buildSearchObjectsArgs(searchValues);
      return { args, executedSql: formatSearchObjectsCall(tool.name, args) };
    }

    for (const parameter of tool.parameters) {
      const input = formRef.current?.elements.namedItem(parameterInputName(parameter.name));
      if (input instanceof HTMLInputElement && parameter.type !== 'boolean') {
        validateParameterInput(input, parameter);
      }
    }
    if (!formRef.current?.checkValidity()) {
      formRef.current?.querySelector<HTMLElement>(':invalid')?.focus();
      return;
    }
    if (takesSql && !sql.trim()) {
      setSqlError('Enter a SQL statement to run.');
      sqlEditorRef.current?.focus();
      return;
    }
    if (takesSql) {
      const executedSql = sqlEditorRef.current?.getSelectedSql() ?? sql;
      return { args: { sql: executedSql }, executedSql };
    }
    return customCall ?? { args: {}, executedSql: '' };
  }, [tool, toolType, takesSql, needsPrincipal, sql, searchValues, customCall]);

  const handleRun = useCallback(async () => {
    if (runningRef.current) return;
    const call = prepareRun();
    if (!call) return;

    runningRef.current = true;
    setStatus('running');

    const startTime = performance.now();

    try {
      const results = await executeTool(tool, call.args);
      dispatch({ type: 'add', tabs: statementTabs(results, call.executedSql, performance.now() - startTime) });
      setStatus('completed');
    } catch (err) {
      setStatus('idle');
      const errorTab: ResultTab = {
        id: generateId(),
        timestamp: new Date(),
        result: null,
        error: err instanceof Error ? err.message : 'Query failed',
        executedSql: call.executedSql,
        executionTimeMs: performance.now() - startTime,
      };
      dispatch({ type: 'add', tabs: [errorTab] });
    } finally {
      runningRef.current = false;
    }
  }, [tool, prepareRun]);

  // Edits in the form leave existing results unchanged.
  const selectTab = useCallback((id: string) => dispatch({ type: 'select', id }), []);
  const closeTab = useCallback((id: string) => dispatch({ type: 'close', id }), []);
  const editQuery = useCallback(() => {
    const input = formRef.current?.querySelector<HTMLElement>('input:not([type="checkbox"]), [role="checkbox"], [data-slot="select-trigger"]');
    if (input) input.focus();
    else sqlEditorRef.current?.focus();
  }, []);

  const handleSqlChange = useCallback((value: string) => {
    updateInputs({ sql: value });
    if (value.trim()) setSqlError('');
  }, [updateInputs]);

  return (
    <>
      <form ref={formRef} noValidate onSubmit={event => { event.preventDefault(); void handleRun(); }} {...stylex.props(layout.stack, styles.form)}>
        {/* Search Objects Form */}
        {toolType === 'search_objects' && (
          <div {...stylex.props(layout.stack, styles.section)}>
            <h2 {...stylex.props(text.label, styles.sectionTitle)}>Search parameters</h2>
            <div {...stylex.props(card.base, card.padded)}>
              <SearchObjectsForm
                values={searchValues}
                errors={searchErrors}
                onChange={handleSearchChange}
              />
            </div>
          </div>
        )}

        {needsPrincipal && (
          <div role="note" {...stylex.props(card.base, card.padded, layout.stack, styles.section)}>
            <h2 {...stylex.props(text.label, styles.sectionTitle)}>This tool needs a named principal</h2>
            <p {...stylex.props(text.sm, text.muted, text.prose, text.pretty, text.anywhere)}>
              DBHub fills in {boundParameters.map(parameter => `${parameter.name} (${parameter.from})`).join(', ')} from
              the caller. Call it from an MCP client that uses a principal's token. It cannot run in the Workbench.
            </p>
          </div>
        )}

        {/* Parameter Form (custom tools only, show before SQL) */}
        {toolType === 'custom' && !needsPrincipal && tool.parameters.length > 0 && (
          <div {...stylex.props(layout.stack, styles.section)}>
            <h2 {...stylex.props(text.label, styles.sectionTitle)}>Parameters</h2>
            <div {...stylex.props(card.base, card.padded)}>
              <ParameterForm
                parameters={tool.parameters}
                values={params}
                onChange={params => updateInputs({ params })}
              />
            </div>
          </div>
        )}

        {/* SQL Editor */}
        {(takesSql || toolType === 'custom') && (
          <div {...stylex.props(layout.stack, styles.section)}>
            <div {...stylex.props(styles.editorHeader)}>
              <h2 id="sql-statement-label" {...stylex.props(text.label, styles.sectionTitle)}>
                SQL statement
              </h2>
              <Button
                type="button"
                variant="ghost"
                onClick={() => copy(editorSql)}
                sx={[styles.copy, styles.copyColor]}
                aria-label={copied ? 'SQL copied' : 'Copy SQL'}
                title="Copy SQL"
              >
                {copied ? (
                  <>
                    <CheckIcon />
                    Copied
                  </>
                ) : (
                  <>
                    <CopyIcon />
                    Copy
                  </>
                )}
              </Button>
            </div>
            <SqlEditor
              ref={sqlEditorRef}
              value={editorSql}
              onChange={takesSql ? handleSqlChange : undefined}
              onRunShortcut={needsPrincipal ? undefined : handleRun}
              disabled={isRunning}
              ariaLabelledBy="sql-statement-label"
              error={sqlError}
              readOnly={!takesSql}
              placeholder={
                takesSql
                  ? 'SELECT * FROM table_name LIMIT 10;'
                  : undefined
              }
            />
            {sqlError && <p id="sql-statement-error" role="alert" {...stylex.props(text.caption, styles.error)}>{sqlError}</p>}
            {copyFailed && <p role="alert" {...stylex.props(text.caption, styles.error)}>Could not copy SQL. Select the statement and copy it manually.</p>}
            <span role="status" {...stylex.props(a11y.srOnly)}>{copied ? 'SQL copied to clipboard.' : ''}</span>
          </div>
        )}

        {/* Run Button */}
        {!needsPrincipal && (
          <div {...stylex.props(styles.run)}>
            <RunButton
              onShortcut={handleRun}
              loading={isRunning}
            />
            <span role="status" {...stylex.props(styles.completed, text.caption, text.muted)}>
              {status === 'completed' && <><span aria-hidden="true" {...stylex.props(styles.completedIcon)}><CheckIcon /></span>{toolType === 'search_objects' ? 'Search completed' : 'Query completed'}</>}
            </span>
          </div>
        )}

      </form>

      {/* Results */}
      {!needsPrincipal && <ResultsTabs
        tabs={tabs}
        activeTabId={activeTabId}
        onTabSelect={selectTab}
        onTabClose={closeTab}
        isLoading={isRunning}
        executedLabel={toolType === 'search_objects' ? 'search call' : toolType === 'explain_sql' ? 'explained SQL' : 'executed SQL'}
        onEditQuery={editQuery}
      />}
    </>
  );
}

function ToolAccessBadge({ readonly }: { readonly?: boolean }) {
  const isReadOnly = readonly === true;
  const Icon = isReadOnly ? Lock : PencilLine;

  return (
    <span
      title={isReadOnly ? 'This tool is restricted to read-only operations.' : 'This tool allows write operations, subject to database permissions.'}
      {...stylex.props(text.xs, styles.badge, isReadOnly ? styles.readOnly : styles.writable)}
    >
      <Icon {...stylex.props(styles.badgeIcon)} aria-hidden="true" />
      {isReadOnly ? 'Read-only' : 'Write access'}
    </span>
  );
}
