import './content.css'
import { Component, createContext, lazy, memo, Suspense, useContext, type ReactNode } from 'react'
import Markdown, { type Components } from 'react-markdown'
import raw from 'rehype-raw'
import sanitize from 'rehype-sanitize'
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { Separator } from '@/components/ui/separator'
import { richText } from './richText'
import { normalizeFormulas, remarkPlugins } from './markdown'
import { cellText, safeUrl } from './table'
import { TableView } from './TableView'
import { SourceCode } from './SourceCode'
import { chartSource, parseChart, type ChartSpec } from './chartData'
import { Skeleton } from '@/components/ui/skeleton'
import { Diagram } from './Diagram'

const DataChart = lazy(() => import('./DataChart'))
const Question = createContext('')
const Formula = lazy(() => import('./Formula'))
const Assistant = createContext(false)
const Streaming = createContext(false)

class Boundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() { return this.state.failed ? this.props.fallback : this.props.children }
}

export function ChartBlock({ spec, source, fallback }: { spec: ChartSpec; source: string; fallback: ReactNode }) {
  return <Boundary fallback={fallback}>
    <Suspense fallback={<Skeleton aria-label="正在加载图表" className="min-h-36" />}>
      <DataChart spec={spec} source={source} />
    </Suspense>
  </Boundary>
}

function link(url: unknown, label: ReactNode) {
  return safeUrl(url)
    ? <a href={url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{label}</a>
    : <>{label}</>
}

function Equation({ source, display = false }: { source: string; display?: boolean }) {
  const original = display ? '$$\n' + source + '\n$$' : '$' + source + '$'
  const fallback = <span className="whitespace-pre-wrap">{original}</span>
  if (useContext(Streaming) || source.length > 4096) return fallback
  return <Boundary fallback={fallback}>
    <Suspense fallback={fallback}><Formula display={display} source={source} original={original} /></Suspense>
  </Boundary>
}

// Only authorised file controls may load an attachment. Embedded pictures remain links.
const components: Components = {
  a: ({ href, children }) => link(href, children),
  img: ({ src, alt }) => link(src, alt || '图片'),
  hr: () => <Separator />,
  table: function AnswerTable({ node, children }) { return <TableView assistant={useContext(Assistant)} node={node}>{children}</TableView> },
  thead: ({ children }) => <TableHeader>{children}</TableHeader>,
  tbody: ({ children }) => <TableBody>{children}</TableBody>,
  tr: ({ children }) => <TableRow>{children}</TableRow>,
  th: ({ children }) => <TableHead>{children}</TableHead>,
  td: ({ children }) => <TableCell>{children}</TableCell>,
  input: ({ checked }) => <span aria-label={checked ? '已完成' : '未完成'}>{checked ? '☑' : '☐'}</span>,
  code: ({ className, children }) => className?.includes('math-inline')
    ? <Equation source={String(children)} /> : <code>{children}</code>,
  pre: function Block({ node, children }) {
    const streaming = useContext(Streaming)
    const question = useContext(Question)
    const code = node?.children[0]
    if (code?.type !== 'element' || code.tagName !== 'code') return <pre className="max-w-full overflow-auto">{children}</pre>
    const language = String(code.properties.className).match(/language-([\w+#-]+)/)?.[1]?.toLowerCase() ?? ''
    const source = cellText(code).replace(/\n$/, '')
    if (language === 'math') return <Equation source={source} display />
    const fallback = <pre className="max-w-full overflow-auto"><code>{source}</code></pre>
    if (!streaming && language === 'smbot-chart') {
      const spec = parseChart(source)
      if (spec) return <ChartBlock spec={spec} key={source} source={chartSource(spec, question)} fallback={fallback} />
    }
    return <Boundary fallback={fallback}>{language === 'mermaid' && !streaming
      ? <Diagram source={source} key={source} />
      : <SourceCode source={source} language={language} streaming={streaming} />}</Boundary>
  },
}

type Props = { text: string; question?: string; streaming?: boolean; appearance?: 'assistant' | 'employee' }

function Body({ text }: { text: string }) {
  const rich = /<[a-zA-Z][^>]*>/.test(text)
  return <Markdown remarkPlugins={remarkPlugins} rehypePlugins={rich ? [raw, [sanitize, richText]] : []}
    components={components}>{normalizeFormulas(text)}</Markdown>
}

export const AIContent = memo(function AIContent({ text, question = '', streaming = false, appearance = 'employee' }: Props) {
  const plain = <div className="whitespace-pre-wrap wrap-anywhere">{text}</div>
  return <div data-appearance={appearance} className="ai-content flex min-w-0 max-w-full flex-col gap-3 wrap-anywhere">
    <Boundary key={streaming ? 'stream' : text} fallback={plain}>
      <Streaming.Provider value={streaming}>
        <Question.Provider value={question}><Assistant.Provider value={appearance === 'assistant'}><Body text={text} /></Assistant.Provider></Question.Provider>
      </Streaming.Provider>
    </Boundary>
  </div>
})
