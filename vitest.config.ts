import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      include: ['src/**/*.{ts,tsx}'],
      exclude: [
        'src/main.tsx',
        'src/vite-env.d.ts',
        'src/test/**',
        'src/**/*.test.{ts,tsx}',
        'src/types/**',
      ],
      thresholds: {
        lines: 85,
        statements: 85,
        functions: 85,
        branches: 75,
        'src/App.tsx': {
          lines: 75,
          statements: 75,
        },
        'src/i18n/**': {
          lines: 80,
          branches: 75,
        },
        'src/stores/**': {
          lines: 80,
          branches: 70,
        },
        'src/lib/**': {
          lines: 80,
          branches: 80,
        },
        'src/components/**': {
          lines: 80,
          branches: 75,
        },
      },
    },
  },
});
