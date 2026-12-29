import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { ParameterValues } from '../components/tool/ParameterForm';
import { DEFAULT_SEARCH_OBJECTS_VALUES } from '../lib/search-objects';
import { readToolInputs, toolQueryWriters } from '../lib/tool-url';
import type { Tool } from '../types/datasource';

export function useToolUrlState(tool: Tool | null, onNavigate: () => void) {
  const [query, setQuery] = useSearchParams();
  const search = useMemo(() => query.toString(), [query]);
  const [sql, setSql] = useState(() => query.get('sql') ?? '');
  const [params, setParams] = useState<ParameterValues>({});
  const [searchValues, setSearchValues] = useState(DEFAULT_SEARCH_OBJECTS_VALUES);
  const synced = useRef<{ tool: Tool; search: string } | null>(null);

  useEffect(() => {
    if (!tool) return;

    // Restore inputs on navigation. Re-reading our own writes would erase raw edits.
    if (synced.current?.tool !== tool || synced.current.search !== search) {
      synced.current = { tool, search };
      const inputs = readToolInputs(query, tool.parameters);
      setSql(inputs.sql);
      setParams(inputs.params);
      setSearchValues(inputs.searchValues);
      onNavigate();
      return;
    }

    const write = toolQueryWriters[tool.kind];
    if (!write) return;

    const timer = setTimeout(() => {
      const next = new URLSearchParams(query);
      write(next, { sql, params, searchValues });
      const nextSearch = next.toString();
      if (nextSearch === search) return;
      synced.current = { tool, search: nextSearch };
      setQuery(next, { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [tool, query, search, setQuery, onNavigate, sql, params, searchValues]);

  return { sql, setSql, params, setParams, searchValues, setSearchValues };
}
