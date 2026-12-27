import * as stylex from '@stylexjs/stylex';
import { colors, elevation, surface } from './tokens.stylex';

// The dark theme. Nothing applies it yet: to turn it on, add `darkTheme` to
// <html> the way main.tsx adds its base styles, with `color-scheme: dark`.
const darkColors = stylex.createTheme(colors, {
  brandAccent: 'oklch(1 0 0)',

  canvas: 'oklch(0.141 0.005 285.823)',
  background: 'oklch(0.21 0.006 285.885)',
  card: 'oklch(0.21 0.006 285.885)',
  popover: 'oklch(0.274 0.006 286.033)',
  sidebar: 'oklch(0.21 0.006 285.885)',
  muted: 'oklch(0.274 0.006 286.033)',
  accent: 'oklch(0.274 0.006 286.033)',
  selection: 'oklch(0.318676 0.007035 285.9938)',

  foreground: 'oklch(0.967 0.001 286.375)',
  mutedForeground: 'oklch(0.705 0.015 286.067)',

  border: 'oklch(0.274 0.006 286.033)',
  borderSubtle: 'oklch(0.25 0.006 286)',
  input: 'oklch(0.56 0.012 286)',
  ring: 'oklch(1 0 0)',

  primary: 'oklch(1 0 0)',
  primaryForeground: 'oklch(0.318676 0.007035 285.9938)',
  disabled: 'oklch(0.274 0.006 286.033)',
  disabledForeground: 'oklch(0.705 0.015 286.067)',

  destructiveForeground: 'oklch(0.704 0.191 22.216)',
  infoForeground: 'oklch(0.707 0.165 254.624)',
  successForeground: 'oklch(0.765 0.177 163.223)',
  warningForeground: 'oklch(0.828 0.189 84.429)',

  syntaxKeyword: 'oklch(0.78 0.1 300)',
  syntaxString: 'oklch(0.765 0.164 163.223)',
  syntaxNumber: 'oklch(0.809 0.098 251.813)',
});

const darkElevation = stylex.createTheme(elevation, {
  control: '0 0 0 1px oklch(1 0 0 / 0.06)',
  raised: '0 0 0 1px oklch(1 0 0 / 0.08)',
  floating: '0 0 0 1px oklch(1 0 0 / 0.1)',
});

const darkSurface = stylex.createTheme(surface, {
  control: 'color-mix(in oklab, oklch(0.56 0.012 286) 32%, transparent)',
  controlHover: 'color-mix(in oklab, oklch(0.56 0.012 286) 64%, transparent)',
  clip: 'border-box',
  edge: '0 -1px oklch(1 0 0 / 0.08)',
  skeletonHighlight: 'oklch(1 0 0 / 0.04)',
  logoOnLight: 'none',
  logoOnDark: 'block',
});

export const darkTheme = [darkColors, darkElevation, darkSurface];
