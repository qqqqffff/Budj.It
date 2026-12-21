import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { proxy: { '/api': 'http://127.0.0.1:8090' } },
  // Everything stays a file: the page's CSP does not allow inline scripts.
  build: { modulePreload: { polyfill: false } },
});
