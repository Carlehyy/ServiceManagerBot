import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(root, 'apps/web/src'),
      '@smbot': resolve(root, 'apps/smbot/src'),
    },
  },
  test: {
    environment: 'node',
    include: [
      'apps/smbot/src/**/*.test.ts',
      'apps/smbot/tests/**/*.test.ts',
      'apps/smbot-daemon/src/**/*.test.ts',
      'apps/smbot-daemon/tests/**/*.test.ts',
      'apps/web/src/**/*.test.ts',
    ],
    testTimeout: 10_000,
  },
})
