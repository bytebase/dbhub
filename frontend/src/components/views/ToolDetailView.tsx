import { useEffect, useReducer, useState, useCallback, useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useParams, Navigate } from 'react-router-dom';
import { fetchSource } from '../../api/sources';
import { executeTool } from '../../api/tools';
import { ApiError } from '../../api/errors';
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
import type { DatabaseType, Tool } from '../../types/datasource';
import { SqlEditor, ParameterForm, SearchObjectsForm, RunButton, ResultsTabs, type ResultTab, type SqlEditorHandle } from '../tool';
import { parseParameterValues, validateParameterInput } from '../tool/ParameterForm';
import { emptyTabs, resultTabsReducer, statementTabs } from '../../lib/result-tabs';
import { Button } from '../ui/button';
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
  const { sourceId, toolName } = useParams<{ sourceId: string; toolName: string }>();
  const [tool, setTool] = useState<Tool | null>(null);
  const [database, setDatabase] = useState<DatabaseType | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<ApiError | null>(null);

  // Ref to access SqlEditor's selection
  const sqlEditorRef = useRef<SqlEditorHandle>(null);

  // Query state
  const [searchErrors, setSearchErrors] = useState<SearchObjectsErrors>({});
  const [{ tabs, activeTabId }, dispatch] = useReducer(resultTabsReducer, emptyTabs);
  const [isRunning, setIsRunning] = useState(false);
  const [justCompleted, setJustCompleted] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const [sqlError, setSqlError] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  const runningRef = useRef(false);
  const runGeneration = useRef(0);

  useEffect(() => {
    if (!justCompleted) return;
    const timer = setTimeout(() => setJustCompleted(false), 2500);
    return () => clearTimeout(timer);
  }, [justCompleted]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (!sourceId || !toolName) return;

    let active = true;
    runGeneration.current++;
    runningRef.current = false;
    setIsRunning(false);
    setJustCompleted(false);
    setIsLoading(true);
    setError(null);
    // Reset result state when switching tools
    dispatch({ type: 'reset' });

    fetchSource(sourceId)
      .then((sourceData) => {
        if (!active) return;
        const foundTool = sourceData.tools.find((t) => t.name === toolName);
        setTool(foundTool || null);
        setDatabase(sourceData.type);
        setIsLoading(false);
      })
      .catch((err: ApiError) => {
        if (!active) return;
        setError(err);
        setIsLoading(false);
      });
    return () => { active = false; runGeneration.current++; };
  }, [sourceId, toolName, loadAttempt]);

  const toolType = tool?.kind;
  const takesSql = toolType === 'execute_sql' || toolType === 'explain_sql';
  // DBHub fills these in from the principal making the call. The Workbench is
  // for operators, who are none, so it shows such a tool and cannot run it.
  const boundParameters = tool?.parameters.filter(parameter => parameter.from) ?? [];
  const needsPrincipal = boundParameters.length > 0;

  const resetFeedback = useCallback(() => {
    setSearchErrors({});
    setSqlError('');
    setCopyError('');
    setCopied(false);
  }, []);
  const { sql, setSql, params, setParams, searchValues, setSearchValues } = useToolUrlState(
    isLoading || error ? null : tool,
    resetFeedback
  );

  const getSqlPreview = useCallback((values?: typeof params): string => {
    if (tool?.kind !== 'custom' || !database) return '';
    // No form to fill in, so show the statement as it is configured. A value
    // in the URL must not pass for the bound one.
    if (needsPrincipal) return tool.statement ?? '';
    return buildSqlPreview(tool, values ?? parseParameterValues(tool.parameters, params), database);
  }, [needsPrincipal, params, tool, database]);

  const handleSearchChange = useCallback((nextValues: SearchObjectsValues) => {
    setSearchValues(nextValues);
    setSearchErrors((prev) => (Object.keys(prev).length > 0 ? validateSearchObjects(nextValues) : prev));
  }, [setSearchValues]);

  const prepareRun = useCallback(() => {
    if (!tool || !toolName || needsPrincipal) return;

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
      return { args, executedSql: formatSearchObjectsCall(toolName, args) };
    }

    for (const parameter of tool.parameters) {
      const input = formRef.current?.elements.namedItem(parameter.name);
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
    const args = parseParameterValues(tool.parameters, params);
    return { args, executedSql: getSqlPreview(args) };
  }, [tool, toolName, toolType, takesSql, needsPrincipal, sql, params, searchValues, getSqlPreview]);

  const handleRun = useCallback(async () => {
    if (!tool || runningRef.current) return;
    const call = prepareRun();
    if (!call) return;

    runningRef.current = true;
    setIsRunning(true);
    setJustCompleted(false);

    const startTime = performance.now();
    const generation = runGeneration.current;

    try {
      const results = await executeTool(tool, call.args);
      if (generation !== runGeneration.current) return;
      dispatch({ type: 'add', tabs: statementTabs(results, call.executedSql, performance.now() - startTime) });
      setJustCompleted(true);
    } catch (err) {
      if (generation !== runGeneration.current) return;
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
      if (generation === runGeneration.current) {
        runningRef.current = false;
        setIsRunning(false);
      }
    }
  }, [tool, prepareRun]);

  const handleCopy = useCallback(async () => {
    const sqlToCopy = takesSql ? sql : getSqlPreview();
    try {
      await navigator.clipboard.writeText(sqlToCopy);
      setCopyError('');
      setCopied(true);
    } catch {
      setCopyError('Could not copy SQL. Select the statement and copy it manually.');
    }
  }, [takesSql, sql, getSqlPreview]);

  const handleSqlChange = useCallback((value: string) => {
    setSql(value);
    if (value.trim()) setSqlError('');
  }, [setSql]);

  if (!sourceId || !toolName) {
    return <Navigate to="/" replace />;
  }

  if (isLoading) return <PageLoading label="Loading tool details…" />;

  if (error) {
    if (error.status === 404) return <Navigate to="/404" replace />;
    return <PageLoadError title="Could not load this tool" message={error.message} onRetry={() => setLoadAttempt(attempt => attempt + 1)} />;
  }

  if (!tool) {
    return <Navigate to="/404" replace />;
  }

  // execute_command (MongoDB / Redis) placeholder: a command document has no input here yet.
  if (toolType === 'execute_command') {
    return (
      <div {...stylex.props(layout.page, layout.narrow)}>
        <div {...stylex.props(layout.stack, styles.placeholderSections)}>
          <div {...stylex.props(styles.heading)}>
            <h1 {...stylex.props(text.page, text.anywhere, styles.title)}>{tool.name}</h1>
            <ToolAccessBadge readonly={tool.readonly} />
          </div>
          <p {...stylex.props(text.body, text.muted, text.prose, text.pretty, text.anywhere, styles.preLine)}>{tool.description}</p>
          <div {...stylex.props(styles.placeholder)}>
            <p {...stylex.props(text.muted)}>
              Interactive UI for this tool is coming soon.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div {...stylex.props(layout.page, layout.narrow)}>
      <div {...stylex.props(layout.stack, styles.sections)}>
        {/* Header */}
        <div {...stylex.props(layout.stack, styles.header)}>
          <div {...stylex.props(styles.heading)}>
            <h1 {...stylex.props(text.page, text.anywhere, styles.title)}>{tool.name}</h1>
            <ToolAccessBadge readonly={tool.readonly} />
          </div>
          <p {...stylex.props(text.body, text.muted, text.prose, text.pretty, text.anywhere)}>{tool.description}</p>
        </div>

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
                  key={`${sourceId}/${toolName}`}
                  parameters={tool.parameters}
                  values={params}
                  onChange={setParams}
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
                  onClick={handleCopy}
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
                value={takesSql ? sql : getSqlPreview()}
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
              {copyError && <p role="alert" {...stylex.props(text.caption, styles.error)}>{copyError}</p>}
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
                {justCompleted && <><span aria-hidden="true" {...stylex.props(styles.completedIcon)}><CheckIcon /></span>{toolType === 'search_objects' ? 'Search completed' : 'Query completed'}</>}
              </span>
            </div>
          )}

        </form>

        {/* Results */}
        {!needsPrincipal && <ResultsTabs
          tabs={tabs}
          activeTabId={activeTabId}
          onTabSelect={id => dispatch({ type: 'select', id })}
          onTabClose={id => dispatch({ type: 'close', id })}
          isLoading={isRunning}
          executedLabel={toolType === 'search_objects' ? 'search call' : toolType === 'explain_sql' ? 'explained SQL' : 'executed SQL'}
          onEditQuery={() => {
            const input = formRef.current?.querySelector<HTMLElement>('input:not([type="checkbox"]), [role="checkbox"], [data-slot="select-trigger"]');
            if (input) input.focus();
            else sqlEditorRef.current?.focus();
          }}
        />}
      </div>
    </div>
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
