import * as stylex from '@stylexjs/stylex';

// Design tokens. `colors`, `elevation`, `surface` and `size` are CSS variables,
// so a theme can replace them (see themes.ts); the rest are build-time
// constants.

/*
 * The Zinc and white brand palette matches docs/docs.json.
 * Surfaces: canvas → working surface → floating surface.
 * Status foregrounds are for text; the base colors are for fills.
 * Cards use 1px borders; pane and table dividers use `size.hairline`. Input
 * edges stay 1px and stronger than layout dividers in both themes.
 */
export const colors = stylex.defineVars({
  brandAccent: 'oklch(0.318676 0.007035 285.9938)',

  canvas: 'oklch(0.985 0 0)',
  background: 'oklch(1 0 0)',
  card: 'oklch(1 0 0)',
  popover: 'oklch(1 0 0)',
  sidebar: 'oklch(0.967 0.001 286.375)',
  muted: 'oklch(0.985 0 0)',
  accent: 'oklch(0.967 0.001 286.375)',
  selection: 'oklch(0.92 0.004 286.32)',

  foreground: 'oklch(0.318676 0.007035 285.9938)',
  mutedForeground: 'oklch(0.48 0.012 286)',

  border: 'oklch(0 0 0 / 0.08)',
  borderSubtle: 'oklch(0 0 0 / 0.05)',
  input: 'oklch(0.65 0.01 286)',
  ring: 'oklch(0.318676 0.007035 285.9938)',

  primary: 'oklch(0.318676 0.007035 285.9938)',
  primaryForeground: 'oklch(1 0 0)',
  disabled: 'oklch(0.967 0.001 286.375)',
  disabledForeground: 'oklch(0.552 0.016 285.938)',

  destructive: 'oklch(0.637 0.237 25.331)',
  destructiveForeground: 'oklch(0.505 0.213 27.518)',
  info: 'oklch(0.623 0.214 259.815)',
  infoForeground: 'oklch(0.488 0.243 264.376)',
  success: 'oklch(0.696 0.17 162.48)',
  successForeground: 'oklch(0.508 0.118 165.612)',
  warning: 'oklch(0.769 0.188 70.08)',
  warningForeground: 'oklch(0.555 0.163 48.998)',

  syntaxKeyword: 'oklch(0.46 0.12 300)',
  syntaxString: 'oklch(0.49 0.1 165.612)',
  syntaxNumber: 'oklch(0.488 0.243 264.376)',
});

export const elevation = stylex.defineVars({
  control: '0 1px 2px oklch(0 0 0 / 0.04)',
  raised:
    '0 0 0 1px oklch(0 0 0 / 0.05), 0 1px 3px oklch(0 0 0 / 0.04), 0 4px 10px -4px oklch(0 0 0 / 0.05)',
  floating:
    '0 0 0 1px oklch(0 0 0 / 0.06), 0 4px 8px -2px oklch(0 0 0 / 0.06), 0 12px 24px -6px oklch(0 0 0 / 0.08)',
});

// What a surface does differently per theme, beyond its colors.
export const surface = stylex.defineVars({
  // Fill of an outlined control (outline button).
  control: 'oklch(1 0 0)',
  controlHover: 'color-mix(in oklab, oklch(0.967 0.001 286.375) 50%, transparent)',
  // Whether a translucent border shows the fill under it.
  clip: 'padding-box',
  // The inner edge line of a floating surface.
  edge: '0 1px oklch(0 0 0 / 0.04)',
  skeletonHighlight: 'oklch(1 0 0 / 0.64)',
  // Which of the two logos is shown.
  logoOnLight: 'block',
  logoOnDark: 'none',
});

export const size = stylex.defineVars({
  // Pane and table dividers: one device pixel.
  hairline: { default: '1px', '@media (min-resolution: 2dppx)': '0.5px' },
  // Control heights that grow to the 44px touch target on a coarse pointer.
  target: { default: '2.25rem', '@media (pointer: coarse)': '2.75rem' },
  targetCompact: { default: '2rem', '@media (pointer: coarse)': '2.75rem' },
});

// Corners: small controls 4px, navigation 6px, controls 8px, surfaces 12px.
export const radius = stylex.defineConsts({
  sm: '0.25rem',
  md: '0.375rem',
  lg: '0.5rem',
  xl: '0.75rem',
  full: '9999px',
});

export const font = stylex.defineConsts({
  sans: 'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  mono: 'ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", monospace',
});

export const motion = stylex.defineConsts({
  duration: '150ms',
  ease: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
  easeInOut: 'cubic-bezier(0.4, 0, 0.2, 1)',
});

export const media = stylex.defineConsts({
  sm: '@media (min-width: 40rem)',
  md: '@media (min-width: 48rem)',
  belowSm: '@media (width < 40rem)',
  coarse: '@media (pointer: coarse)',
});
