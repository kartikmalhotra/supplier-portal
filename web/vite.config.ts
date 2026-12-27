import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// In Docker, nginx does this proxying (see nginx.conf). These settings are for `npm run dev` and `npm run preview`.
const api = process.env.API_URL ?? 'http://localhost:4000';
const proxy = {
  '/api': { target: api, changeOrigin: true },
  '/ws': { target: api, ws: true, changeOrigin: true },
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy },
  preview: { port: 8080, proxy },
  // three.js is large and only the 3D tab needs it. It is loaded on demand (see RfqPage and SupplierRfq),
  // so the warning limit below applies to that one lazy chunk, not to the first page load.
  build: { target: 'es2022', chunkSizeWarningLimit: 1300 },
  test: { environment: 'node', include: ['src/**/*.test.ts'] },
});
