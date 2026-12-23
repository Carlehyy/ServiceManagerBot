import { readFile, readdir, writeFile } from 'node:fs/promises'
import { zipSync } from 'fflate'

const files = await readdir('dist')
if (files.length !== 1 || files[0] !== 'index.html') {
  throw new Error('构建后仍有独立资源。请将脚本、图片和样式内联到 index.html。')
}
const page = await readFile('dist/index.html')
const manifest = await readFile('app.json')
const config = JSON.parse(manifest.toString('utf8'))
if (manifest.length > 8192 || config.schemaVersion !== 1 || config.entry !== 'index.html'
  || !Array.isArray(config.capabilities) || config.capabilities.length !== 0) {
  throw new Error('请检查 app.json 的大小、协议版本、入口和能力声明。')
}
const entries = { 'app.json': manifest, 'index.html': page }
if (config.icon !== undefined) {
  if (config.icon !== 'icon.png') throw new Error('图标名称须为 icon.png')
  const icon = await readFile('icon.png')
  if (icon.length > 65536) throw new Error('图标不能超过 64 KiB')
  entries['icon.png'] = icon
}
const zip = zipSync(entries)
if (Math.max(page.length, zip.length) > 4 * 1024 * 1024) throw new Error('页面或应用包超过 4 MiB')
await writeFile('dist/app.zip', zip)
console.log('可上传的文件为 dist/app.zip')

// 预览容器不打入发布包。与平台一样，先设置策略，再载入网页。
const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; frame-src 'none'"
const escaped = page.toString('utf8').replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
await writeFile('dist/preview.html', `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<title>应用预览</title>
<style>body{margin:0}iframe{display:block;width:100%;height:100dvh;border:0}</style>
<iframe title="应用预览" sandbox="allow-scripts" srcdoc="${escaped}"></iframe>
<script>
  const mode = matchMedia('(prefers-color-scheme: dark)')
  const frame = document.querySelector('iframe')
  function sync() {
    frame.contentWindow.postMessage({type:'smbot:theme',theme:mode.matches?'dark':'light'}, '*')
  }
  window.addEventListener('load', sync)
  mode.addEventListener('change', sync)
</script></html>`)
