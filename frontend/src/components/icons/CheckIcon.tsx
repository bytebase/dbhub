import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';

const styles = stylex.create({
  // Inside a Button the icon takes the button's icon size.
  base: {
    width: 'var(--button-icon-size, 1rem)',
    height: 'var(--button-icon-size, 1rem)',
  },
});

export default function CheckIcon({ sx }: { sx?: StyleXStyles }) {
  return (
    <svg fill="none" viewBox="0 0 24 24" stroke="currentColor" {...stylex.props(styles.base, sx)}>
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
    </svg>
  );
}
