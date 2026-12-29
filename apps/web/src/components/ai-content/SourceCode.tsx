import { useState } from 'react'
import { Copy, Download, WrapText } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  CodeBlock, type CodeBlockLine, CodeBlockExpandButton, CodeBlockHeader, CodeBlockTitle, CodeBlockWrapToggle,
} from '@/components/reui/code-block/code-block'
import { copyContent, downloadContent } from './actions'

// ReUI supplies the +/- gutter. Copy and download still use the original patch.
function diffLines(lines: string[]): CodeBlockLine[] {
  return lines.map((line, i) => {
    const diff = /^\+(?!\+\+ )/.test(line) ? 'add' : /^-(?!-- )/.test(line) ? 'remove' : undefined
    const text = diff ? line.slice(1) : line
    return { number: i + 1, text, tokens: [{ content: text }], state: { diff } }
  })
}

const extensions = new Map(Object.entries({
  ts: 'ts', typescript: 'ts', javascript: 'js', js: 'js', python: 'py', py: 'py', json: 'json',
  diff: 'patch', sql: 'sql', css: 'css', md: 'md', markdown: 'md', yaml: 'yaml', mermaid: 'mmd',
}))

export function SourceCode({ source, language, streaming }: { source: string; language: string; streaming?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const lines = source.length <= 64000 ? source.split('\n') : []
  const large = !lines.length || lines.length > 1500
  const actions = <>
    <Button type="button" variant="ghost" size="icon-xs" title="复制代码" aria-label="复制代码"
      onClick={() => copyContent(source, '代码')}><Copy /></Button>
    <Button type="button" variant="ghost" size="icon-xs" title="下载代码" aria-label="下载代码"
      onClick={() => downloadContent(source, 'code.' + (extensions.get(language) ?? 'txt'))}><Download /></Button>
  </>
  if (large) return <div className="flex min-w-0 flex-col gap-2">
    <div className="flex items-center justify-end gap-1">{actions}</div>
    <pre className="max-h-96 overflow-auto whitespace-pre"><code>{source}</code></pre>
  </div>
  return <CodeBlock className="min-w-0 max-w-full" code={source} language={language || 'text'}
    streaming={streaming} highlight={!streaming} showLineNumbers={lines.length > 1} foldable={lines.length > 8}
    maxLines={18} expanded={expanded} onExpandedChange={setExpanded}
    lines={language === 'diff' ? diffLines(lines) : undefined}>
    <CodeBlockHeader>
      <CodeBlockTitle className="min-w-0 flex-1 truncate">{language || '代码'}</CodeBlockTitle>
      <CodeBlockWrapToggle size="icon-xs" title="自动换行" aria-label="自动换行"><WrapText /></CodeBlockWrapToggle>
      {actions}
    </CodeBlockHeader>
    <CodeBlockExpandButton size="xs">{expanded ? '收起代码' : '展开全部 ' + lines.length + ' 行'}</CodeBlockExpandButton>
  </CodeBlock>
}
