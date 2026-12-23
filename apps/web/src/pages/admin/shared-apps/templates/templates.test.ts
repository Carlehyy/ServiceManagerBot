import { strFromU8, unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { templateZip } from './index'

function extract(kind: 'html' | 'vite') {
  return Object.fromEntries(Object.entries(unzipSync(templateZip(kind))).map(([path, bytes]) => [path, strFromU8(bytes)]))
}

describe('轻量应用开发模板', () => {
  it('解压单文件模板即可取得独立运行的页面和交付给 AI 的说明', () => {
    const files = extract('html')
    expect(Object.keys(files).sort()).toEqual(['AI.md', 'README.md', 'index.html'])
    expect(files['AI.md']).toContain('验收案例')
    expect(files['README.md']).toContain('index.html')
    const html = files['index.html']
    expect(html).not.toMatch(/\b(?:src|href)=/)
    const script = /<script>([\s\S]+?)<\/script>/.exec(html)![1]
    const start = { value: '', validity: { valid: true } }
    const pause = { valueAsNumber: 30, validity: { valid: true } }
    const deadline = { textContent: '' }
    const fields: Record<string, unknown> = {
      '#start': start, '#pause': pause, '#level': {}, '#deadline': deadline,
      '#formula': {}, '#reset': { addEventListener() {} },
    }
    let input!: () => void
    const doc = {
      querySelector: (name: string) => fields[name],
      addEventListener: (_: string, handler: () => void) => { input = handler },
    }
    const win = { addEventListener() {} }
    // 只执行仓库随附的示例，检查用户拿到的计算器能完成跨日计算并处理错误输入。
    new Function('document', 'window', 'parent', script)(doc, win, win)
    start.value = '2026-05-01T20:00'
    input()
    expect(deadline.textContent).toMatch(/05\/02 04:30$/)
    pause.validity.valid = false
    input()
    expect(deadline.textContent).toContain('整数')
  })

  it('Vite 源码包包含入口依赖、预览与打包命令以及有效的发布清单', () => {
    const files = extract('vite')
    const manifest = JSON.parse(files['app.json'])
    expect(manifest).toMatchObject({ schemaVersion: 1, entry: 'index.html', capabilities: [] })
    expect(files[manifest.entry]).toContain('src="./main.ts"')
    expect(files['main.ts']).toContain('./style.css')
    expect(files['style.css']).toContain('data-theme')
    expect(files['AI.md']).toContain('dist/app.zip')
    expect(files['README.md']).toContain('npm run preview')
    const config = JSON.parse(files['package.json'])
    expect(config.scripts.build).toContain('node pack.mjs')
    expect(config.scripts.preview).toContain('vite preview')
    expect(files['pack.mjs']).toContain('dist/app.zip')
    expect(files['vite.config.mjs']).toContain('vite-plugin-singlefile')
    expect(JSON.parse(files['tsconfig.json']).include).toContain('main.ts')
  })
})
