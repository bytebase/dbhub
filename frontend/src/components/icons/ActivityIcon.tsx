import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';

const styles = stylex.create({
  // Inside a Button the icon takes the button's icon size.
  base: {
    width: 'var(--button-icon-size, 1.25rem)',
    height: 'var(--button-icon-size, 1.25rem)',
  },
});

export default function ActivityIcon({ sx }: { sx?: StyleXStyles }) {
  return (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" {...stylex.props(styles.base, sx)}>
      <polyline strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} points="22 12 18 12 15 21 9 3 6 12 2 12" />
    </svg>
  );
}
