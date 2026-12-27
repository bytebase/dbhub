import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';

const styles = stylex.create({
  // Inside a Button the icon takes the button's icon size.
  base: {
    width: 'var(--button-icon-size, 1rem)',
    height: 'var(--button-icon-size, 1rem)',
  },
});

export default function CopyIcon({ sx }: { sx?: StyleXStyles }) {
  return (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" {...stylex.props(styles.base, sx)}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
    </svg>
  );
}
