import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'

export default defineConfig({
  publicDir: false,
  build: { modulePreload: false },
  plugins: [viteSingleFile()],
})
