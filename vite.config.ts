import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  root: resolve(root, 'apps/web'),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': resolve(root, 'apps/web/src') },
  },
  build: {
    outDir: resolve(root, 'dist/web'),
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/api': { target: 'http://127.0.0.1:3111', changeOrigin: false },
    },
  },
})
