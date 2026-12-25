import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { bundleLimitPlugin, ENTRY_BUNDLE_LIMITS } from './scripts/bundleLimit.ts';

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), bundleLimitPlugin(ENTRY_BUNDLE_LIMITS)],
  build: {
    chunkSizeWarningLimit: 650,
  },
});
