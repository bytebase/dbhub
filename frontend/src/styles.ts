import * as stylex from '@stylexjs/stylex';
import { colors, font, media, motion, radius } from './tokens.stylex';

// Styles shared across components. A component's own styles stay in its file.

// UI hierarchy: page 24px, section/body 16px, labels/code 14px, captions 13px.
export const text = stylex.create({
  xs: { fontSize: '0.75rem', lineHeight: 1.5 },
  caption: { fontSize: '0.8125rem', lineHeight: 1.5 },
  sm: { fontSize: '0.875rem', lineHeight: 1.5 },
  base: { fontSize: '1rem', lineHeight: 1.5 },
  // 16px on a phone, where a smaller input makes iOS zoom the page.
  control: { fontSize: { default: '1rem', [media.sm]: '0.875rem' }, lineHeight: 1.5 },
  body: { fontSize: '1rem', lineHeight: 1.6 },
  label: { fontSize: '0.875rem', lineHeight: 1.5, fontWeight: 500 },
  code: { fontSize: '0.875rem', lineHeight: 1.5 },
  section: { fontSize: '1rem', lineHeight: 1.5, fontWeight: 600 },
  page: { fontSize: '1.5rem', lineHeight: 1.25, letterSpacing: '-0.02em', fontWeight: 600 },

  mono: { fontFamily: font.mono },
  muted: { color: colors.mutedForeground },
  tabular: { fontVariantNumeric: 'tabular-nums' },
  anywhere: { overflowWrap: 'anywhere' },
  pretty: { textWrap: 'pretty' },
  prose: { maxWidth: '65ch' },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});

export const focus = stylex.create({
  ring: {
    outlineStyle: { default: null, ':focus-visible': 'solid' },
    outlineWidth: { default: null, ':focus-visible': '2px' },
    outlineColor: { default: null, ':focus-visible': colors.ring },
  },
  inset: { outlineOffset: { default: null, ':focus-visible': '-2px' } },
  offset: { outlineOffset: { default: null, ':focus-visible': '2px' } },
});

export const transition = stylex.create({
  colors: {
    transitionProperty:
      'color, background-color, border-color, outline-color, text-decoration-color, fill, stroke',
    transitionTimingFunction: motion.ease,
    transitionDuration: motion.duration,
  },
  opacity: {
    transitionProperty: 'opacity',
    transitionTimingFunction: motion.ease,
    transitionDuration: motion.duration,
  },
});

export const a11y = stylex.create({
  srOnly: {
    position: 'absolute',
    width: '1px',
    height: '1px',
    margin: '-1px',
    padding: 0,
    borderWidth: 0,
    overflow: 'hidden',
    clipPath: 'inset(50%)',
    whiteSpace: 'nowrap',
  },
});

export const layout = stylex.create({
  // A page's column: centered, with the page gutters.
  page: {
    width: '100%',
    marginInline: 'auto',
    paddingInline: { default: '1rem', [media.sm]: '2rem' },
    paddingBlock: { default: '1.5rem', [media.sm]: '2.5rem' },
  },
  narrow: { maxWidth: '56rem' },
  wide: { maxWidth: '72rem' },
  // Children in a column, `gap` apart.
  stack: { display: 'flex', flexDirection: 'column' },
  // A child of a stack that keeps its own width.
  start: { alignSelf: 'flex-start' },
});

export const card = stylex.create({
  base: {
    borderWidth: '1px',
    borderColor: colors.border,
    borderRadius: radius.xl,
    backgroundColor: colors.card,
  },
  padded: { padding: { default: '1rem', [media.sm]: '1.5rem' } },
});
