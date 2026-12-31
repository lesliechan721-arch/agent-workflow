import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

import { vitestWorkerOptions } from '../cli/scripts/test-workers.mjs';

export default defineConfig({
  plugins: [react()],
  test: {
    ...vitestWorkerOptions(),
    testTimeout: process.platform === 'win32' ? 30_000 : 15_000,
    environment: 'jsdom',
    setupFiles: ['./tests/setup.ts'],
    include: ['tests/**/*.test.{ts,tsx}'],
    globals: false,
    restoreMocks: true,
    clearMocks: true,
  },
});
