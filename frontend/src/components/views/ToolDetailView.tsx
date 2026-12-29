import { useEffect, useState, useCallback, useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { useParams, Navigate, useSearchParams } from 'react-router-dom';
import { fetchSource } from '../../api/sources';
import { executeTool, type QueryResult } from '../../api/tools';
import { ApiError } from '../../api/errors';
import { generateId } from '../../lib/utils';
import type { Tool } from '../../types/datasource';
import { SqlEditor, ParameterForm, SearchObjectsForm, RunButton, ResultsTabs, type ResultTab, type SqlEditorHandle } from '../tool';
import { parseParameterValues, validateParameterInput, type ParameterValues } from '../tool/ParameterForm';
import {
  DEFAULT_SEARCH_OBJECTS_VALUES,
  buildSearchObjectsArgs,
  formatSearchObjectsCall,
  isSearchDetailLevel,
  isSearchObjectType,
  supportsSchemaFilter,
  supportsTableFilter,
  validateSearchObjects,
  type SearchObjectsErrors,
  type SearchObjectsValues,
} from '../tool/SearchObjectsForm';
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
  const [searchParams, setSearchParams] = useSearchParams();
  const [tool, setTool] = useState<Tool | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [error, setError] = useState<ApiError | null>(null);

  // Ref to access SqlEditor's selection
  const sqlEditorRef = useRef<SqlEditorHandle>(null);

  // Query state
  const [sql, setSql] = useState(() => {
    // Only for execute_sql tools - read from URL on mount
    return searchParams.get('sql') || '';
  });
  const [params, setParams] = useState<ParameterValues>({});
  const [searchValues, setSearchValues] = useState<SearchObjectsValues>(DEFAULT_SEARCH_OBJECTS_VALUES);
  const [searchErrors, setSearchErrors] = useState<SearchObjectsErrors>({});
  const [resultTabs, setResultTabs] = useState<ResultTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [justCompleted, setJustCompleted] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const [sqlError, setSqlError] = useState('');
  const formRef = useRef<HTMLFormElement>(null);
  const runningRef = useRef(false);
  const runGeneration = useRef(0);
  const syncedSearch = useRef<string | null>(null);
  const hydratedTool = useRef<Tool | null>(null);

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
    setResultTabs([]);
    setActiveTabId(null);

    fetchSource(sourceId)
      .then((sourceData) => {
        if (!active) return;
        const foundTool = sourceData.tools.find((t) => t.name === toolName);
        setTool(foundTool || null);
        setIsLoading(false);
      })
      .catch((err: ApiError) => {
        if (!active) return;
        setError(err);
        setIsLoading(false);
      });
    return () => { active = false; runGeneration.current++; };
  }, [sourceId, toolName, loadAttempt]);

  // Determine tool type
  const getToolType = useCallback((): 'execute_sql' | 'execute_command' | 'search_objects' | 'custom' => {
    if (!tool) return 'custom';
    if (tool.name.startsWith('execute_sql')) return 'execute_sql';
    if (tool.name.startsWith('execute_command')) return 'execute_command';
    if (tool.name.startsWith('search_objects')) return 'search_objects';
    return 'custom';
  }, [tool]);

  const toolType = getToolType();
  // DBHub fills these in from the principal making the call. The Workbench is
  // for operators, who are none, so it shows such a tool and cannot run it.
  const boundParameters = tool?.parameters.filter(parameter => parameter.from) ?? [];
  const needsPrincipal = boundParameters.length > 0;

  // Ignore our own debounced URL writes; hydrate on navigation or a new tool.
  useEffect(() => {
    if (!tool || isLoading) return;
    const search = searchParams.toString();
    if (hydratedTool.current === tool && syncedSearch.current === search) return;
    hydratedTool.current = tool;
    syncedSearch.current = search;
    setParams(Object.fromEntries(tool.parameters.flatMap(parameter => {
      const value = searchParams.get(parameter.name);
      return value === null ? [] : [[parameter.name, value]];
    })));
    const urlObjectType = searchParams.get('object_type');
    const urlDetailLevel = searchParams.get('detail_level');
    setSearchValues({
      object_type: isSearchObjectType(urlObjectType) ? urlObjectType : DEFAULT_SEARCH_OBJECTS_VALUES.object_type,
      detail_level: isSearchDetailLevel(urlDetailLevel) ? urlDetailLevel : DEFAULT_SEARCH_OBJECTS_VALUES.detail_level,
      pattern: searchParams.get('pattern') ?? DEFAULT_SEARCH_OBJECTS_VALUES.pattern,
      schema: searchParams.get('schema') ?? '',
      table: searchParams.get('table') ?? '',
      limit: searchParams.get('limit') ?? DEFAULT_SEARCH_OBJECTS_VALUES.limit,
    });
    setSearchErrors({});
    setSql(searchParams.get('sql') || '');
    setSqlError('');
    setCopyError('');
    setCopied(false);
  }, [tool, isLoading, searchParams]);

  // Update URL when sql changes (debounced for execute_sql tools)
  useEffect(() => {
    if (toolType !== 'execute_sql' || isLoading) return;

    const timer = setTimeout(() => {
      setSearchParams((currentParams) => {
        const newParams = new URLSearchParams(currentParams);

        if (sql.trim()) {
          newParams.set('sql', sql);
        } else {
          newParams.delete('sql');
        }

        syncedSearch.current = newParams.toString();
        return newParams;
      }, { replace: true });
    }, 300);

    return () => clearTimeout(timer);
  }, [sql, toolType, isLoading, setSearchParams]);

  // Update URL when params change (debounced for custom tools)
  useEffect(() => {
    if (toolType !== 'custom' || isLoading) return;

    const timer = setTimeout(() => {
      setSearchParams((currentParams) => {
        const newParams = new URLSearchParams(currentParams);

        // Clear all non-reserved params first
        Array.from(newParams.keys()).forEach(key => {
          if (key !== 'sql') {
            newParams.delete(key);
          }
        });

        // Add current param values
        Object.entries(params).forEach(([key, value]) => {
          if (value !== undefined && value !== null && value !== '') {
            newParams.set(key, String(value));
          }
        });

        syncedSearch.current = newParams.toString();
        return newParams;
      }, { replace: true });
    }, 300);

    return () => clearTimeout(timer);
  }, [params, toolType, isLoading, setSearchParams]);

  // Update URL when search_objects filters change (debounced)
  useEffect(() => {
    if (toolType !== 'search_objects' || isLoading) return;

    const timer = setTimeout(() => {
      setSearchParams((currentParams) => {
        const newParams = new URLSearchParams(currentParams);
        for (const key of ['object_type', 'detail_level', 'pattern', 'schema', 'table', 'limit']) {
          newParams.delete(key);
        }

        if (searchValues.object_type !== DEFAULT_SEARCH_OBJECTS_VALUES.object_type) {
          newParams.set('object_type', searchValues.object_type);
        }
        if (searchValues.detail_level !== DEFAULT_SEARCH_OBJECTS_VALUES.detail_level) {
          newParams.set('detail_level', searchValues.detail_level);
        }
        if (searchValues.pattern !== DEFAULT_SEARCH_OBJECTS_VALUES.pattern) {
          newParams.set('pattern', searchValues.pattern);
        }
        if (supportsSchemaFilter(searchValues.object_type) && searchValues.schema.trim()) {
          newParams.set('schema', searchValues.schema.trim());
        }
        if (supportsTableFilter(searchValues.object_type) && searchValues.table.trim()) {
          newParams.set('table', searchValues.table.trim());
        }
        if (searchValues.limit.trim() && searchValues.limit.trim() !== DEFAULT_SEARCH_OBJECTS_VALUES.limit) {
          newParams.set('limit', searchValues.limit.trim());
        }

        syncedSearch.current = newParams.toString();
        return newParams;
      }, { replace: true });
    }, 300);

    return () => clearTimeout(timer);
  }, [searchValues, toolType, isLoading, setSearchParams]);

  // Transform statement placeholders to named format
  const transformedStatement = useCallback((): string => {
    if (!tool?.statement) return '';
    let transformedSql = tool.statement;
    let questionMarkIndex = 0;

    // Replace $1, $2, etc. or ? with :param_name
    // For $N placeholders, use the number to look up the parameter (1-indexed)
    // For ? placeholders, use sequential order
    transformedSql = transformedSql.replace(/\$(\d+)|\?/g, (_match, num) => {
      let param;
      if (num) {
        // $N placeholder - use the number (1-indexed) to find parameter
        param = tool.parameters[parseInt(num, 10) - 1];
      } else {
        // ? placeholder - use sequential order
        param = tool.parameters[questionMarkIndex];
        questionMarkIndex++;
      }
      return param ? `:${param.name}` : ':?';
    });

    return transformedSql;
  }, [tool]);

  // Get SQL with values substituted for preview
  const getSqlPreview = useCallback((): string => {
    // No form to fill in, so show the statement as it is configured. A value
    // in the URL must not pass for the bound one.
    if (needsPrincipal) return tool?.statement ?? '';
    let sqlText = transformedStatement();

    Object.entries(parseParameterValues(tool?.parameters ?? [], params)).forEach(([name, value]) => {
      if (value !== undefined && value !== '') {
        const displayValue =
          typeof value === 'string'
            ? `'${value.replace(/'/g, "''")}'`
            : String(value);
        sqlText = sqlText.replace(new RegExp(`:${name}\\b`, 'g'), displayValue);
      }
    });

    return sqlText;
  }, [transformedStatement, needsPrincipal, params, tool]);

  const handleSearchChange = useCallback((nextValues: SearchObjectsValues) => {
    setSearchValues(nextValues);
    setSearchErrors((prev) => (Object.keys(prev).length > 0 ? validateSearchObjects(nextValues) : prev));
  }, []);

  // Run query
  const handleRun = useCallback(async () => {
    if (!tool || !toolName || needsPrincipal || runningRef.current) return;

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
    } else {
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
      if (toolType === 'execute_sql' && !sql.trim()) {
        setSqlError('Enter a SQL statement to run.');
        sqlEditorRef.current?.focus();
        return;
      }
    }

    runningRef.current = true;
    setIsRunning(true);
    setJustCompleted(false);

    const startTime = performance.now();
    const generation = runGeneration.current;
    const searchArgs = toolType === 'search_objects' ? buildSearchObjectsArgs(searchValues) : null;
    const sqlToExecute = toolType === 'execute_sql'
      ? sqlEditorRef.current?.getSelectedSql() ?? sql
      : toolType === 'search_objects' && searchArgs
        ? formatSearchObjectsCall(toolName, searchArgs)
        : getSqlPreview();

    try {
      let queryResults: QueryResult[];

      if (toolType === 'execute_sql') {
        queryResults = await executeTool(toolName, { sql: sqlToExecute });
      } else if (toolType === 'search_objects' && searchArgs) {
        queryResults = await executeTool(toolName, searchArgs);
      } else {
        queryResults = await executeTool(toolName, parseParameterValues(tool.parameters, params));
      }

      if (generation !== runGeneration.current) return;
      const endTime = performance.now();
      const duration = endTime - startTime;
      const timestamp = new Date();
      const isBatch = queryResults.length > 1;

      // One tab per statement, so a multi-statement batch's results don't get
      // collapsed into a single tab - only the first tab's time reflects the
      // whole batch's duration, since the others didn't wait separately.
      const newTabs: ResultTab[] = queryResults.map((result, index) => ({
        id: generateId(),
        // Offset timestamps so tabs from the same run sort stably and get distinct ids/keys.
        timestamp: new Date(timestamp.getTime() + index),
        result,
        error: null,
        executedSql: result.sql ?? sqlToExecute,
        executionTimeMs: index === 0 ? duration : undefined,
        statementIndex: isBatch ? index + 1 : undefined,
        statementTotal: isBatch ? queryResults.length : undefined,
      }));
      setResultTabs(prev => [...newTabs, ...prev]);
      setActiveTabId(newTabs[0]?.id ?? null);
      setJustCompleted(true);
    } catch (err) {
      if (generation !== runGeneration.current) return;
      const errorTab: ResultTab = {
        id: generateId(),
        timestamp: new Date(),
        result: null,
        error: err instanceof Error ? err.message : 'Query failed',
        executedSql: sqlToExecute,
        executionTimeMs: performance.now() - startTime,
      };
      setResultTabs(prev => [errorTab, ...prev]);
      setActiveTabId(errorTab.id);
    } finally {
      if (generation === runGeneration.current) {
        runningRef.current = false;
        setIsRunning(false);
      }
    }
  }, [tool, toolName, toolType, needsPrincipal, sql, params, searchValues, getSqlPreview]);

  const handleCopy = useCallback(async () => {
    const sqlToCopy = toolType === 'execute_sql' ? sql : getSqlPreview();
    try {
      await navigator.clipboard.writeText(sqlToCopy);
      setCopyError('');
      setCopied(true);
    } catch {
      setCopyError('Could not copy SQL. Select the statement and copy it manually.');
    }
  }, [toolType, sql, getSqlPreview]);

  const handleSqlChange = useCallback((value: string) => {
    setSql(value);
    if (value.trim()) setSqlError('');
  }, []);

  const handleTabClose = useCallback((idToClose: string) => {
    setResultTabs(prev => {
      const index = prev.findIndex(tab => tab.id === idToClose);
      const newTabs = prev.filter(tab => tab.id !== idToClose);

      if (idToClose === activeTabId && newTabs.length > 0) {
        const nextIndex = Math.min(index, newTabs.length - 1);
        setActiveTabId(newTabs[nextIndex].id);
      } else if (newTabs.length === 0) {
        setActiveTabId(null);
      }

      return newTabs;
    });
  }, [activeTabId]);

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
          {toolType !== 'search_objects' && (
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
                value={toolType === 'execute_sql' ? sql : getSqlPreview()}
                onChange={toolType === 'execute_sql' ? handleSqlChange : undefined}
                onRunShortcut={needsPrincipal ? undefined : handleRun}
                disabled={isRunning}
                ariaLabelledBy="sql-statement-label"
                error={sqlError}
                readOnly={toolType !== 'execute_sql'}
                placeholder={
                  toolType === 'execute_sql'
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
          tabs={resultTabs}
          activeTabId={activeTabId}
          onTabSelect={setActiveTabId}
          onTabClose={handleTabClose}
          isLoading={isRunning}
          executedLabel={toolType === 'search_objects' ? 'search call' : 'executed SQL'}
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
