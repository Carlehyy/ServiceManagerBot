import { describe, expect, it } from 'vitest'
import { renderFlowchart, longPreview, renderChatDiagram } from './renderFlowchart'

describe('本地流程图', () => {
  it('绘制长图的分支、回路、中文和换行，生成静态图片', () => {
    const src = renderFlowchart(
      [
        '%% 测试',
        'graph TD',
        'classDef entry font-weight:bold;',
        'A["开始;第一步<br>检查"]:::entry --> B{通过吗}',
        'B -->|否| C[修复]',
        'C --> A',
        'B -->|是| D[通过]',
        'D --> E[发布]',
      ].join('\n'),
    )
    expect(src).toMatch(/^data:image\/svg\+xml/)
    const svg = decodeURIComponent(src!)
    expect(svg.match(/class="edge"/g)).toHaveLength(5)
    expect(svg).toContain('data-from="C" data-to="A"')
    expect(svg).toContain('开始;第一步')
    expect(svg).toContain('发布')
    expect(svg).not.toMatch(/@import|<script|href=|foreignObject/i)
  })
  it('识别同一行的紧凑语法', () => {
    const svg = decodeURIComponent(renderFlowchart('flowchart LR;A-->B;B-->C;')!)
    expect(svg.match(/class="edge"/g)).toHaveLength(2)
  })
  it.each([
    'A -->',
    'A --> B[坏节点',
    'A --> B\nB -->',
    'A --> B\nclick B "https://example.org"',
    'A --> B\nstyle B fill:url(x)',
    'A --> B[<script>]',
    'A --> B' + 'a'.repeat(12000),
  ])('图不完整、超限或包含活动内容时回退 %#', (body) => {
    expect(renderFlowchart('graph TD\n' + body)).toBeNull()
  })
})

it('长图取景围绕开头节点，宽分支不挤小预览，原图和普通图保持不变', () => {
  const full = renderFlowchart(
    'graph TD\nA[开始] --> B --> C --> D --> E --> F --> G --> H --> I --> J\nJ --> K[提交给平台团队]\nJ --> L[开发负责人]\nJ --> M[内部用户]',
  )!
  const frame = (src: string) =>
    decodeURIComponent(src)
      .match(/viewBox="([^"]+)"/)![1]!
      .split(' ')
      .map(Number)
  const original = frame(full)
  const thumb = longPreview(full)!
  expect(frame(thumb)[2]).toBeLessThan(original[2]!)
  expect(frame(full)).toEqual(original)
  expect(decodeURIComponent(thumb).match(/class="node"/g)).toHaveLength(13)
  expect(longPreview(renderFlowchart('graph LR\nA --> B --> C')!)).toBeUndefined()
  expect(longPreview(renderFlowchart('graph TD\nA --> B --> C --> D')!)).toBeTruthy()
})

describe('对话图表', () => {
  it.each([
    'graph LR\nA --> B',
    'sequenceDiagram\nAlice->>Bob: 确认\nBob-->>Alice: 完成',
    'classDiagram\nOrder --> Item',
    'stateDiagram-v2\n[*] --> Active\nActive --> [*]',
    'erDiagram\nORDER ||--o{ ITEM : contains',
  ])('本地绘制，保留社区的类型限制 %s', source => {
    const src = renderChatDiagram(source)
    expect(src).toMatch(/^data:image\/svg\+xml/)
    expect(decodeURIComponent(src!)).not.toMatch(/@import|<script|href=|onerror=/)
    if (!source.startsWith('graph')) expect(renderFlowchart(source)).toBeNull()
  })
  it.each([
    'graph TD\nA-->', 'pie\n"ok":2', 'flowchart LR\nA --> B\nclick A "https://example.org"',
    'classDiagram\nOrder --> Item\nlink Order "javascript:alert(1)"',
    'sequenceDiagram\nA->>B: <img src=x>', 'graph LR\nA --> B' + 'x'.repeat(12000),
  ])('无效、不支持、超限和含外链的图返回空值 %#', source => {
    expect(renderChatDiagram(source)).toBeNull()
  })
})

it('聊天图使用当前主题的画布和文字颜色，只接受纯色', () => {
  for (const text of ['flowchart LR\nA --> B', 'sequenceDiagram\nA->>B: 确认']) {
    const themed = decodeURIComponent(renderChatDiagram(text, { bg: '#123456', fg: '#abcdef' })!)
    expect(themed).toContain('--bg:#123456;--fg:#abcdef')
    const invalid = renderChatDiagram(text, { bg: 'url(https://example.org)', fg: '#fff' })
    expect(invalid).toBe(renderChatDiagram(text))
  }
})
