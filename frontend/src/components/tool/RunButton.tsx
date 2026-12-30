import { useEffect } from 'react';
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
  loading: boolean;
}

export function RunButton({ onShortcut, loading }: RunButtonProps) {
  useEffect(() => {
    if (loading) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
      if (event.target instanceof Element && event.target.closest('.cm-editor')) return;
      // During the opening animation, focus can still be on the dialog's trigger.
      if (document.querySelector('[role=dialog]')) return;
      event.preventDefault();
      onShortcut();
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [loading, onShortcut]);

  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
  const shortcutKey = isMac ? '⌘' : 'Ctrl';

  return (
    <Button type="submit" disabled={loading} aria-busy={loading} sx={styles.button} title={`Run (${shortcutKey}+Enter)`}>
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
