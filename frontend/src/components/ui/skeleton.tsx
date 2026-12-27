import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import { colors, radius, surface } from '../../tokens.stylex';

const shimmer = stylex.keyframes({
  to: { backgroundPosition: '-200% 0' },
});

const styles = stylex.create({
  base: {
    borderRadius: radius.sm,
    backgroundColor: colors.muted,
    backgroundImage: `linear-gradient(120deg, transparent 40%, ${surface.skeletonHighlight}, transparent 60%)`,
    backgroundPosition: '0 0',
    backgroundSize: '200% 100%',
    backgroundAttachment: 'fixed',
    animationName: shimmer,
    animationDuration: '2s',
    animationDelay: '-1s',
    animationTimingFunction: 'linear',
    animationIterationCount: 'infinite',
  },
});

function Skeleton({ sx }: { sx?: StyleXStyles }) {
  return <div data-slot="skeleton" {...stylex.props(styles.base, sx)} />;
}

export { Skeleton };
