import { defineConfig, type Plugin } from 'vite'
import { readFile, writeFile } from 'node:fs/promises'
import { gzip } from 'node:zlib'
import { promisify } from 'node:util'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = dirname(fileURLToPath(import.meta.url))

// 公网 HTTP 入口支持 gzip。在构建机预压缩，避免运行时重复压缩大脚本。
function compressedAssets(): Plugin {
  return {
    name: 'compressed-assets',
    apply: 'build',
    async writeBundle(options, bundle) {
      if (!options.dir) return
      const dir = options.dir
      await Promise.all(Object.keys(bundle).filter(name => /\.(m?js|css)$/.test(name)).map(async name => {
        const file = resolve(dir, name)
        const bytes = await readFile(file)
        if (bytes.length >= 1024) await writeFile(file + '.gz', await promisify(gzip)(bytes, { level: 9 }))
      }))
    },
  }
}

export default defineConfig({
  root: resolve(root, 'apps/web'),
  plugins: [react(), tailwindcss(), compressedAssets()],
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
