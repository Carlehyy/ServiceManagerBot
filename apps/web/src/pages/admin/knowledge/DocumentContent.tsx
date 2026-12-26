import { useEffect, useRef, useState } from 'react'
import { Maximize, Minus, Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { Dialog, DialogHeader, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { ChatMarkdown } from '../digital-employee/chatMarkdown'
import { galleryImage, type KnowledgeDocument } from './memberApi'
import { isAccessLostError } from './memberFlow'
import { mergedText, readableImages, type ArticleBlock } from './detailFlow'

export type Article = { content: string; revision?: number; more?: boolean; blocks?: ArticleBlock[] }

type FigureProps = { endpoint: string; page: number; lost: () => void; anchor?: string }
type Photo = { url: string; width: number; height: number }

// Leave capacity for document polling and user actions even on a page of tiny icons.
function figureQueue() {
  let active = 0
  const waiting: (() => void)[] = []
  return async (load: () => Promise<void>) => {
    if (active >= 3) await new Promise<void>(resolve => waiting.push(resolve))
    else active++
    try { await load() }
    finally {
      const next = waiting.shift()
      if (next) next()
      else active--
    }
  }
}

function Figure({ endpoint, page, lost, id, label, target, enqueue }: FigureProps & {
  id: string; label: string; target: boolean; enqueue: ReturnType<typeof figureQueue>
}) {
  const host = useRef<HTMLElement>(null)
  const [photo, setPhoto] = useState<Photo>()
  const [error, fail] = useState(false)
  const [retry, refresh] = useState(0)
  const [scale, zoom] = useState(0)
  useEffect(() => {
    const el = host.current!
    const c = new AbortController()
    let url = ''
    setPhoto(undefined)
    fail(false)
    async function load() {
      if (c.signal.aborted) return
      try {
        const blob = await galleryImage(endpoint, { page, figure: id }, c.signal)
        if (c.signal.aborted) return
        url = URL.createObjectURL(blob)
        const image = new Image()
        image.src = url
        await image.decode()
        if (!c.signal.aborted) setPhoto({ url, width: image.naturalWidth, height: image.naturalHeight })
      } catch (e) {
        if (c.signal.aborted) return
        if (isAccessLostError(e)) lost()
        else fail(true)
      }
    }
    if (!window.IntersectionObserver) {
      void enqueue(load)
      return () => { c.abort(); if (url) URL.revokeObjectURL(url) }
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect()
        void enqueue(load)
      }
    }, { rootMargin: '350px' })
    observer.observe(el)
    return () => {
      observer.disconnect()
      c.abort()
      if (url) URL.revokeObjectURL(url)
    }
  }, [endpoint, id, page, lost, retry, enqueue])
  useEffect(() => {
    if (target) host.current?.scrollIntoView({ block: 'center' })
  }, [target, photo])
  const graphic = (size: number) => photo && <svg role="img" aria-label={label} className="max-w-none"
    style={{ width: size * 100 + '%' }} viewBox={`0 0 ${photo.width} ${photo.height}`}>
    <image href={photo.url} width={photo.width} height={photo.height} />
  </svg>
  return <figure ref={host} className={target ? 'relative ring-2 ring-primary' : 'relative'}>
    {error ? <div className="flex flex-wrap items-center justify-center gap-2 py-6" role="alert">
      插图加载失败<Button variant="outline" size="sm" onClick={() => refresh(n => n + 1)}>重试</Button>
    </div> : !photo ? <Skeleton className="aspect-video w-full" aria-label="正在加载插图" /> : <>
      {graphic(1)}
      <div className="absolute end-2 top-2">
        <Button variant="outline" size="icon-sm" aria-label={'放大' + label} onClick={() => zoom(1)}><Maximize /></Button>
      </div>
      {scale > 0 && <Dialog open onOpenChange={v => { if (!v) zoom(0) }}>
        <DialogContent className="sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle className="truncate pe-8">{label}</DialogTitle>
            <DialogDescription className="sr-only">可缩放并滚动查看原图。</DialogDescription>
          </DialogHeader>
          <div className="max-h-[68dvh] min-w-0 overflow-auto">{graphic(scale)}</div>
          <div className="flex items-center justify-center gap-2">
            <Button variant="outline" size="icon" aria-label="缩小图片" disabled={scale <= 0.5} onClick={() => zoom(scale - 0.25)}><Minus /></Button>
            <Button variant="ghost" onClick={() => zoom(1)}>{Math.round(scale * 100)}%</Button>
            <Button variant="outline" size="icon" aria-label="放大图片" disabled={scale >= 3} onClick={() => zoom(scale + 0.25)}><Plus /></Button>
          </div>
        </DialogContent>
      </Dialog>}
    </>}
  </figure>
}

const marker = /!\[([^\]\r\n]{0,200})\]\(figure:([a-f0-9]{64})\)/g

export function DocumentContent({ doc, article, endpoint, page, lost, anchor }: FigureProps & {
  doc: KnowledgeDocument; article: Article
}) {
  const [mode, change] = useState('merged')
  const [enqueue] = useState(figureQueue)
  const blocks = article.blocks
  const text = blocks ? mergedText(blocks) : article.content
  const pictures = !doc.manual && !doc.web && /\.(docx|pdf)$/i.test(doc.name)
  const figures = pictures ? [...text.matchAll(marker)] : []
  const [chosen, choose] = useState<number>()
  const articleRoot = useRef<HTMLElement>(null)
  const start = chosen ?? figures.findIndex(m => m[2] === anchor)
  const markdown = (value: string, key: number) => value.trim() &&
    <ChatMarkdown key={key} text={doc.manual ? value : readableImages(value)} />
  let offset = 0
  const body = figures.flatMap((m, i) => {
    const before = text.slice(offset, m.index)
    offset = m.index + m[0].length
    return [markdown(before, i), <Figure key={i + '-' + m[2]} endpoint={endpoint} page={page} lost={lost} enqueue={enqueue}
      label={'插图 ' + (i + 1) + (m[1] ? ' · ' + m[1] : '')} id={m[2]!} target={i === start} />]
  })
  return <section className="flex min-w-0 flex-col gap-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <h3 className="font-semibold">文档内容</h3>
        {figures.length > 0 && <Select value="" onValueChange={v => {
          if (!v) return
          change('merged')
          const index = Number(v)
          choose(index)
          articleRoot.current?.querySelectorAll('figure')[index]?.scrollIntoView({ block: 'center' })
        }}>
          <SelectTrigger aria-label="定位插图" size="sm"><SelectValue placeholder={'插图 · ' + figures.length} /></SelectTrigger>
          <SelectContent>{figures.map((_, i) => <SelectItem key={i} value={String(i)}>第 {i + 1} 张图</SelectItem>)}</SelectContent>
        </Select>}
      </div>
      <ToggleGroup type="single" size="sm" variant="outline" value={mode} aria-label="阅读方式" onValueChange={v => { if (v) change(v) }}>
        <ToggleGroupItem value="merged">图文阅读</ToggleGroupItem>
        {blocks?.length ? <ToggleGroupItem value="chunks">分块 · {blocks.length}</ToggleGroupItem> : null}
        <ToggleGroupItem value="raw">查看文本</ToggleGroupItem>
      </ToggleGroup>
    </div>
    {anchor && start < 0 && <p role="status" className="text-sm text-muted-foreground">未定位到对应插图。{article.more ? '可逐段查看或打开原版预览。' : '请打开原版预览或下载原文。'}</p>}
    <article ref={articleRoot} className="flex min-w-0 flex-col gap-4 text-sm leading-relaxed wrap-anywhere">
      {mode === 'chunks' ? blocks?.map((b, i) => <section key={i} className="flex flex-col gap-2 border-b pb-4">
        <h4 className="text-xs font-medium text-muted-foreground">{i + 1} · {{ text: '正文', ocr: '文字识别', caption: '图片描述' }[b.kind]}</h4>
        <p className="whitespace-pre-wrap">{readableImages(b.text)}</p>
      </section>) : mode === 'raw' || (!doc.manual && /\.txt$/i.test(doc.name)) ?
        <div className="whitespace-pre-wrap">{pictures ? readableImages(article.content) : article.content}</div> :
        !text.trim() ? <p>本段没有正文，请切换到分块查看识别内容。</p> : <>{body}{markdown(text.slice(offset), figures.length)}</>}
    </article>
  </section>
}
