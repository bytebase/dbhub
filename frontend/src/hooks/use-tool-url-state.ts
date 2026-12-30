import { useEffect, useMemo, useReducer, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { readToolInputs, toolQueryWriters, type ToolInputs } from '../lib/tool-url';
import type { Tool } from '../types/datasource';

export function useToolUrlState(tool: Tool, onNavigate: () => void) {
  const [query, setQuery] = useSearchParams();
  const search = useMemo(() => query.toString(), [query]);
  const [inputs, updateInputs] = useReducer(
    (current: ToolInputs, changes: Partial<ToolInputs>) => ({ ...current, ...changes }),
    query,
    query => readToolInputs(query, tool.parameters)
  );
  const synced = useRef(search);

  useEffect(() => {
    // Restore inputs on navigation. Re-reading our own writes would erase raw edits.
    if (synced.current !== search) {
      synced.current = search;
      updateInputs(readToolInputs(query, tool.parameters));
      onNavigate();
      return;
    }

    const write = toolQueryWriters[tool.kind];
    if (!write) return;

    const timer = setTimeout(() => {
      const next = new URLSearchParams(query);
      write(next, inputs);
      const nextSearch = next.toString();
      if (nextSearch === search) return;
      synced.current = nextSearch;
      setQuery(next, { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [tool.kind, inputs, query, search, setQuery, onNavigate, tool.parameters]);

  return { ...inputs, updateInputs };
}
