import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import type { ParameterValues } from '../lib/tool-parameters';
import { readToolInputs, toolQueryWriters } from '../lib/tool-url';
import type { Tool } from '../types/datasource';

export function useToolUrlState(tool: Tool, onNavigate: () => void) {
  const [query, setQuery] = useSearchParams();
  const search = useMemo(() => query.toString(), [query]);
  const inputs = useMemo(() => readToolInputs(query, tool.parameters), [query, tool.parameters]);
  const [sql, setSql] = useState(inputs.sql);
  const [params, setParams] = useState<ParameterValues>(inputs.params);
  const [searchValues, setSearchValues] = useState(inputs.searchValues);
  const synced = useRef(search);

  useEffect(() => {
    // Restore inputs on navigation. Re-reading our own writes would erase raw edits.
    if (synced.current !== search) {
      synced.current = search;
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
      synced.current = nextSearch;
      setQuery(next, { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [tool.kind, inputs, query, search, setQuery, onNavigate, sql, params, searchValues]);

  return { sql, setSql, params, setParams, searchValues, setSearchValues };
}
