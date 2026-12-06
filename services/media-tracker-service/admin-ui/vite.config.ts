import path from 'node:path';
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * The admin SPA is served by the tracker at `/admin/`.
 *
 * Development: `npm run dev:admin` starts Vite on :5173; it proxies `/admin/api`
 * to the tracker on :4300. Production: `npm run build:admin` writes
 * `admin-ui/dist`, which the Docker image copies next to `dist/`.
 */
export default defineConfig({
  root: rootDir,
  base: '/admin/',
  plugins: [react()],
  css: {
    // Load the SPA's own PostCSS config explicitly: the build is invoked with
    // `--config admin-ui/vite.config.ts` from the service root, and relying on
    // cwd discovery would silently skip Tailwind.
    postcss: path.join(rootDir, 'postcss.config.js'),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      '/admin/api': {
        target: 'http://127.0.0.1:4300',
        changeOrigin: false,
      },
    },
  },
});
