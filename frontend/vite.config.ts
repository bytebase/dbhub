import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import stylex from '@stylexjs/unplugin'
import path from 'path'

// https://vite.dev/config/
export default defineConfig({
  // StyleX goes first, so that React Fast Refresh sees its output.
  plugins: [
    stylex.vite({
      unstable_moduleResolution: { type: 'commonJS', rootDir: __dirname },
      // `sx` is the prop our components take; it is not rewritten on elements.
      sxPropName: false,
      // The browsers the Workbench has always been written for. Without this the
      // plugin takes browserslist's defaults and rewrites `oklch()` colors and
      // logical properties into fallbacks for browsers that cannot run the app.
      lightningcssOptions: {
        targets: { chrome: 111 << 16, firefox: 128 << 16, safari: (16 << 16) | (4 << 8) },
      },
    }),
    react(),
  ],
  build: {
    outDir: path.resolve(__dirname, '../dist/public'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
      '/mcp': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
      '/healthz': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
})
