import { Input as InputPrimitive } from '@base-ui/react/input';
import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import type * as React from 'react';
import { colors, media, motion, radius, surface } from '../../tokens.stylex';

const styles = stylex.create({
  control: {
    position: 'relative',
    display: 'inline-flex',
    width: '100%',
    borderWidth: '1px',
    borderColor: {
      default: colors.input,
      ':has([aria-invalid="true"])': `color-mix(in oklab, ${colors.destructive} 36%, transparent)`,
      ':has(:focus-visible)': {
        default: colors.ring,
        ':has([aria-invalid="true"])': `color-mix(in oklab, ${colors.destructive} 64%, transparent)`,
      },
    },
    borderRadius: radius.lg,
    backgroundColor: { default: colors.background, ':has(:disabled)': colors.disabled },
    backgroundClip: surface.clip,
    color: { default: null, ':has(:disabled)': colors.disabledForeground },
    fontSize: { default: '1rem', [media.sm]: '0.875rem' },
    lineHeight: 1.5,
    boxShadow: {
      default: null,
      ':has(:focus-visible)': {
        default: `0 0 0 3px color-mix(in oklab, ${colors.ring} 24%, transparent)`,
        ':has([aria-invalid="true"])': `0 0 0 3px color-mix(in oklab, ${colors.destructive} 16%, transparent)`,
      },
    },
    transitionProperty: 'box-shadow',
    transitionTimingFunction: motion.ease,
    transitionDuration: motion.duration,
  },
  input: {
    width: '100%',
    minWidth: 0,
    height: { default: '2.125rem', [media.sm]: '1.875rem' },
    paddingInline: 'calc(0.75rem - 1px)',
    borderRadius: 'inherit',
    lineHeight: { default: '2.125rem', [media.sm]: '1.875rem' },
    outlineStyle: 'none',
    '::placeholder': { color: colors.mutedForeground },
  },
});

type InputProps = Omit<
  InputPrimitive.Props & React.RefAttributes<HTMLInputElement>,
  'className' | 'style'
> & {
  /** Styles for the bordered control around the input. */
  sx?: StyleXStyles;
  /** Styles for the input element itself. */
  inputSx?: StyleXStyles;
};

function Input({ sx, inputSx, ...props }: InputProps) {
  return (
    <span data-slot="input-control" {...stylex.props(styles.control, sx)}>
      <InputPrimitive data-slot="input" {...props} {...stylex.props(styles.input, inputSx)} />
    </span>
  );
}

export { Input, type InputProps };
