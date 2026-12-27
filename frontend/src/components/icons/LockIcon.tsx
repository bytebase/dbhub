import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';

const styles = stylex.create({
  // Inside a Button the icon takes the button's icon size.
  base: {
    width: 'var(--button-icon-size, 1rem)',
    height: 'var(--button-icon-size, 1rem)',
  },
});

export default function LockIcon({ sx }: { sx?: StyleXStyles }) {
  return (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" {...stylex.props(styles.base, sx)}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
    </svg>
  );
}
