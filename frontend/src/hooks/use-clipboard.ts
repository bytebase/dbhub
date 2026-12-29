import { useCallback, useEffect, useRef, useState } from 'react';

export function useClipboard(successMs?: number) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const attempt = useRef(0);

  // A pending write must not restore feedback after navigation or dialog close.
  const reset = useCallback(() => {
    attempt.current++;
    setStatus('idle');
  }, []);

  useEffect(() => {
    if (status !== 'copied' || !successMs) return;
    const timer = setTimeout(() => setStatus('idle'), successMs);
    return () => clearTimeout(timer);
  }, [status, successMs]);

  async function copy(text: string) {
    const id = ++attempt.current;
    try {
      await navigator.clipboard.writeText(text);
      if (id === attempt.current) setStatus('copied');
    } catch {
      if (id === attempt.current) setStatus('error');
    }
  }

  return { copy, reset, copied: status === 'copied', failed: status === 'error' };
}
