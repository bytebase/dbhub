import { useEffect, useRef } from 'react';
import * as stylex from '@stylexjs/stylex';
import { PlayIcon } from 'lucide-react';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { text } from '../../styles';
import { size } from '../../tokens.stylex';

const styles = stylex.create({
  button: { width: 'fit-content', height: size.target, minHeight: size.target },
  // Both labels share one grid cell, so the button keeps the wider one's width.
  labels: { display: 'grid' },
  label: {
    display: 'inline-flex',
    gridRowStart: 1,
    gridColumnStart: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: '0.5rem',
  },
  hidden: { visibility: 'hidden' },
  icon: { width: '1rem', height: '1rem' },
  shortcut: { marginLeft: '0.5rem', opacity: 0.8 },
});

interface RunButtonProps {
  onShortcut: () => void;
  disabled?: boolean;
  loading?: boolean;
}

export function RunButton({ onShortcut, disabled = false, loading = false }: RunButtonProps) {
  const onShortcutRef = useRef(onShortcut);
  const disabledRef = useRef(disabled);
  const loadingRef = useRef(loading);

  useEffect(() => {
    onShortcutRef.current = onShortcut;
    disabledRef.current = disabled;
    loadingRef.current = loading;
  }, [onShortcut, disabled, loading]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        const target = event.target as HTMLElement;
        const isInEditorOrDialog = target.closest('.cm-editor, [role=dialog]') !== null;

        if (!isInEditorOrDialog && !disabledRef.current && !loadingRef.current) {
          event.preventDefault();
          onShortcutRef.current();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);

    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
  const shortcutKey = isMac ? '⌘' : 'Ctrl';

  return (
    <Button type="submit" disabled={disabled || loading} aria-busy={loading} sx={styles.button} title={`Run (${shortcutKey}+Enter)`}>
      <span {...stylex.props(styles.labels)}>
        <span aria-hidden={loading || undefined} {...stylex.props(styles.label, loading && styles.hidden)}>
          <PlayIcon {...stylex.props(styles.icon)} />
          Run
          <span {...stylex.props(text.xs, styles.shortcut)}>{shortcutKey}+Enter</span>
        </span>
        <span aria-hidden={!loading || undefined} {...stylex.props(styles.label, !loading && styles.hidden)}>
          <Spinner sx={styles.icon} />
          Running…
        </span>
      </span>
    </Button>
  );
}
