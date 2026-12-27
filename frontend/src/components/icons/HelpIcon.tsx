import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';

const styles = stylex.create({
  // Inside a Button the icon takes the button's icon size.
  base: {
    width: 'var(--button-icon-size, 1.25rem)',
    height: 'var(--button-icon-size, 1.25rem)',
  },
});

export default function HelpIcon({ sx }: { sx?: StyleXStyles }) {
  return (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" {...stylex.props(styles.base, sx)}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
  );
}
