import { defineConfig, type Plugin } from 'vite'
import { cp, readFile, writeFile } from 'node:fs/promises'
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

// 白板编辑器按文件名动态加载字体，内网运行时从本机静态目录提供。
function boardFonts(): Plugin {
  const fonts = resolve(root, 'node_modules/@excalidraw/excalidraw/dist/prod/fonts')
  return {
    name: 'board-fonts',
    configureServer(server) {
      server.middlewares.use('/note-assets/fonts', (req, res, next) => {
        const path = req.url?.slice(1)
        if (!path || !/^[\w-]+\/[\w.-]+\.woff2$/.test(path)) return next()
        void readFile(resolve(fonts, path)).then(data => {
          res.setHeader('Content-Type', 'font/woff2')
          res.end(data)
        }, () => next())
      })
    },
    async writeBundle(options) {
      if (options.dir) await cp(fonts, resolve(options.dir, 'note-assets/fonts'), { recursive: true })
    },
  }
}

// Keep pinned plugin packages outside the public web root. Only the authenticated
// download routes can serve them, including in the cloud image that copies dist/.
function pluginPackages(): Plugin {
  return {
    name: 'server-plugin-packages',
    apply: 'build',
    async writeBundle() {
      const dir = 'integrations/plugins/octop-packages'
      await cp(resolve(root, 'apps/smbot/src', dir), resolve(root, 'dist/smbot', dir), { recursive: true })
    },
  }
}

export default defineConfig({
  root: resolve(root, 'apps/web'),
  plugins: [react(), tailwindcss(), boardFonts(), compressedAssets(), pluginPackages()],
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
