import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import * as stylex from '@stylexjs/stylex';
import type { StyleXStyles } from '@stylexjs/stylex';
import type * as React from 'react';
import { colors, media, motion, radius, surface } from '../../tokens.stylex';

const styles = stylex.create({
  base: {
    position: 'relative',
    display: 'inline-flex',
    flexShrink: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: '0.5rem',
    borderWidth: '1px',
    borderRadius: radius.lg,
    fontSize: { default: '1rem', [media.sm]: '0.875rem' },
    lineHeight: 1.5,
    fontWeight: 500,
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    outlineStyle: 'none',
    pointerEvents: { default: null, ':disabled': 'none' },
    boxShadow: {
      default: null,
      ':focus-visible': `0 0 0 1px ${colors.background}, 0 0 0 3px ${colors.ring}`,
    },
    transitionProperty: 'background-color, box-shadow',
    transitionTimingFunction: motion.ease,
    transitionDuration: motion.duration,
    // Read by the icon rule in index.css.
    '--button-icon-size': { default: '1.125rem', [media.sm]: '1rem' },
    // On a touch screen the hit area is at least 44px, whatever the button's size.
    '::after': {
      content: { default: null, [media.coarse]: '""' },
      position: 'absolute',
      width: '100%',
      height: '100%',
      minWidth: '2.75rem',
      minHeight: '2.75rem',
    },
  },
});

// A disabled button cannot be hovered (`pointer-events: none`), so the order
// StyleX gives `:hover` and `:disabled` does not matter here.
const variants = stylex.create({
  default: {
    borderColor: { default: colors.primary, ':disabled': 'transparent' },
    backgroundColor: {
      default: colors.primary,
      ':is([data-pressed])': `color-mix(in oklch, ${colors.primary} 80%, oklch(0 0 0))`,
      ':disabled': colors.disabled,
      ':hover': `color-mix(in oklch, ${colors.primary} 90%, oklch(0 0 0))`,
      ':active': `color-mix(in oklch, ${colors.primary} 80%, oklch(0 0 0))`,
    },
    color: { default: colors.primaryForeground, ':disabled': colors.disabledForeground },
  },
  outline: {
    borderColor: { default: colors.border, ':disabled': 'transparent' },
    backgroundColor: {
      default: surface.control,
      ':is([data-pressed])': surface.controlHover,
      ':disabled': colors.disabled,
      ':hover': surface.controlHover,
    },
    backgroundClip: surface.clip,
    color: { default: null, ':disabled': colors.disabledForeground },
  },
  ghost: {
    borderColor: 'transparent',
    backgroundColor: {
      default: null,
      ':is([data-pressed])': colors.accent,
      ':disabled': colors.disabled,
      ':hover': colors.accent,
    },
    color: { default: null, ':disabled': colors.disabledForeground },
  },
});

const sizes = stylex.create({
  default: {
    height: { default: '2.25rem', [media.sm]: '2rem' },
    paddingInline: 'calc(0.75rem - 1px)',
  },
  xs: {
    height: { default: '1.75rem', [media.sm]: '1.5rem' },
    gap: '0.25rem',
    paddingInline: 'calc(0.5rem - 1px)',
    borderRadius: radius.sm,
    fontSize: { default: '0.875rem', [media.sm]: '0.75rem' },
    '--button-icon-size': { default: '1rem', [media.sm]: '0.875rem' },
  },
  icon: {
    width: { default: '2.25rem', [media.sm]: '2rem' },
    height: { default: '2.25rem', [media.sm]: '2rem' },
  },
  'icon-xl': {
    width: { default: '2.75rem', [media.sm]: '2.5rem' },
    height: { default: '2.75rem', [media.sm]: '2.5rem' },
    '--button-icon-size': { default: '1.25rem', [media.sm]: '1.125rem' },
  },
});

interface ButtonProps extends Omit<useRender.ComponentProps<'button'>, 'className' | 'style'> {
  variant?: keyof typeof variants;
  size?: keyof typeof sizes;
  /** Styles applied after the button's own. */
  sx?: StyleXStyles;
}

function Button({ variant = 'default', size = 'default', sx, render, ...props }: ButtonProps) {
  const typeValue: React.ButtonHTMLAttributes<HTMLButtonElement>['type'] =
    render ? undefined : 'button';

  const defaultProps = {
    ...stylex.props(styles.base, variants[variant], sizes[size], sx),
    'data-slot': 'button',
    // What the icon rule in index.css matches. `data-slot` cannot be it: a
    // trigger that renders as a Button replaces it with its own.
    'data-button': '',
    type: typeValue,
  };

  return useRender({
    defaultTagName: 'button',
    props: mergeProps<'button'>(defaultProps, props),
    render,
  });
}

export { Button };
