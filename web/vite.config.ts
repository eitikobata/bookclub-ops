import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = 'http://localhost:3000';

// Served by the API under /app/ in production; in development the API is proxied.
export default defineConfig({
  base: '/app/',
  plugins: [react()],
  server: {
    proxy: Object.fromEntries(['/auth', '/incidents', '/tickets', '/metrics', '/causes'].map((p) => [p, api])),
  },
});
