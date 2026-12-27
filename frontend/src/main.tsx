import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import * as stylex from '@stylexjs/stylex'
import './index.css'
import App from './App.tsx'
import { colors } from './tokens.stylex'

// The tokens index.css needs, under names a plain stylesheet can use.
const styles = stylex.create({
  html: {
    '--app-canvas': colors.canvas,
    '--app-foreground': colors.foreground,
    '--app-border': colors.border,
    '--app-ring': colors.ring,
    '--app-selection': colors.selection,
    colorScheme: 'light',
  },
})

document.documentElement.classList.add(...(stylex.props(styles.html).className ?? '').split(' '))

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
