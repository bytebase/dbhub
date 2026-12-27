import * as stylex from '@stylexjs/stylex';
import { AlertCircle } from 'lucide-react';
import { Button } from './ui/button';
import { Skeleton } from './ui/skeleton';
import { a11y, card, layout, text } from '../styles';
import { colors, media } from '../tokens.stylex';

const styles = stylex.create({
  page: { gap: '1.5rem' },
  heading: { gap: '0.75rem' },
  titleBar: { width: '12rem', maxWidth: '100%', height: '1.75rem' },
  subtitleBar: { width: '20rem', maxWidth: '100%', height: '1rem' },
  panel: { gap: '1.5rem' },
  rows: { gap: '1.25rem' },
  row: { display: 'grid', gridTemplateColumns: '1fr 2fr 1fr', gap: '1rem' },
  cell: { width: '100%', height: '1rem' },
  sectionBar: { width: '8rem', height: '1.25rem' },
  fields: {
    display: 'grid',
    gridTemplateColumns: { default: null, [media.sm]: 'repeat(2, minmax(0, 1fr))' },
    gap: '1.5rem',
  },
  field: { gap: '0.75rem' },
  termBar: { width: '6rem', height: '0.75rem' },
  valueBar: { width: '100%', height: '1.25rem' },

  error: { gap: '1rem' },
  alert: { display: 'flex', alignItems: 'flex-start', gap: '0.75rem' },
  alertIcon: {
    flexShrink: 0,
    width: '1.25rem',
    height: '1.25rem',
    marginTop: '0.125rem',
    color: colors.destructiveForeground,
  },
  alertText: { minWidth: 0, gap: '0.5rem' },
  message: { whiteSpace: 'pre-wrap' },
  retry: { minHeight: '2.75rem' },
});

export function PageLoading({ label, layout: pageLayout = 'details' }: { label: string; layout?: 'details' | 'table' }) {
  return (
    <div {...stylex.props(layout.page, pageLayout === 'table' ? layout.wide : layout.narrow, layout.stack, styles.page)} role="status" aria-label={label}>
      <span {...stylex.props(a11y.srOnly)}>{label}</span>
      <div aria-hidden="true" {...stylex.props(layout.stack, styles.heading)}>
        <Skeleton sx={styles.titleBar} />
        <Skeleton sx={styles.subtitleBar} />
      </div>
      <div aria-hidden="true" {...stylex.props(card.base, card.padded, layout.stack, styles.panel)}>
        {pageLayout === 'table' ? (
          <div {...stylex.props(layout.stack, styles.rows)}>
            {Array.from({ length: 7 }, (_, row) => (
              <div key={row} {...stylex.props(styles.row)}>
                {Array.from({ length: 3 }, (_, column) => <Skeleton key={column} sx={styles.cell} />)}
              </div>
            ))}
          </div>
        ) : (
          <>
            <Skeleton sx={styles.sectionBar} />
            <div {...stylex.props(styles.fields)}>
              {Array.from({ length: 6 }, (_, index) => (
                <div key={index} {...stylex.props(layout.stack, styles.field)}>
                  <Skeleton sx={styles.termBar} />
                  <Skeleton sx={styles.valueBar} />
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function PageLoadError({ title, message, onRetry }: { title: string; message: string; onRetry: () => void }) {
  return (
    <div {...stylex.props(layout.page, layout.narrow)}>
      <div {...stylex.props(card.base, card.padded, layout.stack, styles.error)}>
        <div role="alert" {...stylex.props(styles.alert)}>
          <AlertCircle aria-hidden="true" {...stylex.props(styles.alertIcon)} />
          <div {...stylex.props(layout.stack, styles.alertText)}>
            <h1 {...stylex.props(text.section)}>{title}</h1>
            <p {...stylex.props(text.sm, text.muted, text.prose, text.anywhere, styles.message)}>{message}</p>
          </div>
        </div>
        <Button variant="outline" sx={[styles.retry, layout.start]} onClick={event => { event.currentTarget.closest('main')?.focus(); onRetry(); }}>Try again</Button>
      </div>
    </div>
  );
}
