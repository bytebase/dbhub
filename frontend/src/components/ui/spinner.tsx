import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import { Loader2Icon } from 'lucide-react';
import { colors } from '../../tokens.stylex';

const spin = stylex.keyframes({
  to: { transform: 'rotate(360deg)' },
});

const styles = stylex.create({
  base: {
    color: colors.brandAccent,
    animationName: spin,
    animationDuration: '1s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
  },
});

function Spinner({
  sx,
  ...props
}: Omit<React.ComponentProps<typeof Loader2Icon>, 'className' | 'style'> & { sx?: StyleXStyles }) {
  return <Loader2Icon aria-label="Loading" role="status" {...props} {...stylex.props(styles.base, sx)} />;
}

export { Spinner };
