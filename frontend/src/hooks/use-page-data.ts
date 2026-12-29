import { useCallback, useEffect, useReducer, useState } from 'react';
import { ApiError } from '../api/errors';
import { fetchSource } from '../api/sources';

type Result<T> = { data: T; error: null } | { data: null; error: ApiError };

/** Pass a stable loader. A changed loader or retry starts a new page request. */
export function usePageData<T>(load: () => Promise<T> | undefined) {
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const [result, setResult] = useState<{ load: typeof load; attempt: number } & Result<T>>();

  useEffect(() => {
    let active = true;
    load()?.then(
      data => {
        if (active) setResult({ load, attempt, data, error: null });
      },
      reason => {
        if (!active) return;
        const error = reason instanceof ApiError ? reason : new ApiError('Failed to load data', 0);
        setResult({ load, attempt, data: null, error });
      },
    );
    return () => { active = false; };
  }, [load, attempt]);

  // Hide the previous route's data immediately, even before the effect runs.
  if (result?.load !== load || result.attempt !== attempt) {
    return { isLoading: true, data: null, error: null, retry } as const;
  }
  return { isLoading: false, data: result.data, error: result.error, retry } as const;
}

export function useSource(sourceId?: string, toolName?: string) {
  // Switching tools on one source also reloads its definitions.
  const load = useCallback(() => sourceId ? fetchSource(sourceId) : undefined, [sourceId, toolName]);
  return usePageData(load);
}
