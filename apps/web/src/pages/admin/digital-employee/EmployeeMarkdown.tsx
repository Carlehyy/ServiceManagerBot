import './employee-markdown.css'
import { memo, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import gfm from 'remark-gfm'
import breaks from 'remark-breaks'
import highlight from 'rehype-highlight'
import raw from 'rehype-raw'
import sanitize, { type Options } from 'rehype-sanitize'
import { toast } from 'sonner'
import { copyText } from '@/lib/clipboard'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Separator } from '@/components/ui/separator'

function link(url: string | undefined, label: ReactNode) {
  return url && /^(https?:\/\/|mailto:)/i.test(url)
    ? <a href={url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{label}</a>
    : <>{label}</>
}

// Parse formatting only, then discard attributes before applying syntax highlighting.
export const richText: Options = {
  tagNames: [
    'p', 'div', 'span', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote',
    'strong', 'b', 'em', 'i', 'u', 's', 'del', 'sup', 'sub', 'kbd', 'code', 'pre',
    'ol', 'ul', 'li', 'input', 'a', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  ],
  attributes: {
    a: ['href'], img: ['src', 'alt'], code: [['className', /^language-[\w+#-]+$/]],
    input: ['checked'], ol: ['start'],
  },
  strip: ['script', 'style', 'iframe', 'object', 'svg', 'math', 'template'],
}

// Never request an arbitrary remote image from a reply.
// Workspace files get separately authorised preview/download controls below the body.
const components: Components = {
  a: ({ href, children }) => link(href,children),
  img: ({ src, alt }) => link(typeof src === 'string' ? src : '',alt || '图片'),
  hr: () => <Separator />,
  table: ({ children }) => <Table>{children}</Table>,
  thead: ({ children }) => <TableHeader>{children}</TableHeader>,
  tbody: ({ children }) => <TableBody>{children}</TableBody>,
  tr: ({ children }) => <TableRow>{children}</TableRow>,
  th: ({ children }) => <TableHead>{children}</TableHead>,
  td: ({ children }) => <TableCell>{children}</TableCell>,
  input: ({ checked }) => <span aria-label={checked ? '已完成' : '未完成'}>{checked ? '☑' : '☐'}</span>,
  pre: ({ children, node }) => {
    const code = node?.children[0]
    const language = code?.type === 'element' && String(code.properties.className).match(/language-([\w+#-]+)/)?.[1]
    return <Card size="sm" className="min-w-0 max-w-full">
      <CardHeader><CardTitle>{language || '代码'}</CardTitle>
        <CardAction><Button type="button" variant="ghost" size="xs" onClick={e => {
          const text = e.currentTarget.closest('[data-slot=card]')?.querySelector('pre')?.textContent ?? ''
          void copyText(text.replace(/\n$/, '')).then(ok => toast(ok ? '已复制代码' : '复制失败，请手动选择文字'))
        }}>复制</Button></CardAction>
      </CardHeader>
      <CardContent><pre className="max-w-full overflow-x-auto font-mono text-xs leading-5 whitespace-pre">{children}</pre></CardContent>
    </Card>
  },
}

export const EmployeeMarkdown = memo(function EmployeeMarkdown({ text, streaming }: { text: string; streaming?: boolean }) {
  const syntax = !streaming && text.length <= 64000 ? [highlight] : []
  const rich = /<[a-zA-Z][^>]*>/.test(text)
  return <div className="employee-markdown flex min-w-0 max-w-full flex-col gap-3 wrap-anywhere">
    <Markdown remarkPlugins={[gfm,breaks]} rehypePlugins={rich ? [raw, [sanitize, richText], ...syntax] : syntax} components={components}>{text}</Markdown>
  </div>
})
