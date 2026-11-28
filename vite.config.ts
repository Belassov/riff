import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

/**
 * @fontsource CSS lists every face twice: `url(….woff2) format('woff2'), url(….woff) format('woff')`.
 * WebView2 (and every browser of the last decade) only ever requests woff2, but Vite still copies the legacy
 * `.woff` files into the build (≈1 MB). Drop the woff alternative before Vite's CSS pipeline sees it.
 */
function woff2Only(): Plugin {
  return {
    name: 'riff:woff2-only',
    enforce: 'pre',
    transform(code, id) {
      if (!/[\/]@fontsource[\/].*\.css(\?|$)/.test(id)) return null;
      return { code: code.replace(/,\s*url\([^)]*\.woff\)\s*format\((['"])woff\1\)/g, ''), map: null };
    },
  };
}

// Tauri expects a fixed dev port. `npm run dev` alone runs the UI in a browser with the mock backend.
export default defineConfig({
  plugins: [woff2Only(), react()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  // The mock backend ships only in dev / tests, or in a demo build: `VITE_RIFF_MOCK=1 npx vite build` (src/api/index.ts).
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**', '**/crates/**', '**/target/**', '**/data/**'] } },
  build: { target: 'es2022', sourcemap: false, chunkSizeWarningLimit: 2000 },
  // Unit tests run in Russian (src/i18n/testSetup.ts) — the original UI language the existing tests assert.
  test: { environment: 'jsdom', include: ['src/**/*.test.ts', 'src/**/*.test.tsx'], setupFiles: ['src/i18n/testSetup.ts'] },
});
