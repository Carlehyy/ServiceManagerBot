import { readableImages } from './detailFlow'
import { useEffect, useState, type ReactNode } from 'react'
import { BookOpen, ChevronDown, ChevronRight, Files, Images, Info, LibraryBig, Network } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem } from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Documents } from './Documents'
import { Gallery } from './Gallery'
import { WikiGraph } from './WikiGraph'
import { WikiReader } from './WikiReader'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from '@/components/ui/sheet'
import { ChatMarkdown } from '../digital-employee/chatMarkdown'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Skeleton } from '@/components/ui/skeleton'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import {
  knowledgeRequest,
  KNOWLEDGE_PATH,
  downloadKnowledgeDocument,
  type KnowledgeDocument,
  type KnowledgeLibrary,
} from './memberApi'
import { documentStatusView, isAccessLostError, knowledgeErrorCode, knowledgeErrorMessage } from './memberFlow'

type Article = { sources?: string[]; content: string; revision?: number; more?: boolean }
type Draft = { folder?: string; title: string; content: string; id?: string; revision?: number }
type Props = {
  library: KnowledgeLibrary
  libraries: KnowledgeLibrary[]
  back: () => void
  select: (id: string) => void
  actions: ReactNode
  download: (d: KnowledgeDocument) => void
  remove: (d: KnowledgeDocument) => void
  stalled: boolean
  busy: boolean
  reloadVersion: number

  problem: string
  docs?: KnowledgeDocument[]
  children: (open: (id: string, part?: number) => void) => ReactNode
  reload: () => void
  lost: () => void
}

function Editor({ path, draft, close, saved }: { path: string; draft: Draft; close: () => void; saved: () => void }) {
  const [value, set] = useState(draft)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function publish() {
    setBusy(true)
    try {
      const result = await knowledgeRequest<{ unfiled?: boolean }>(path + '/articles', 'POST', value)
      if (result.unfiled) toast.warning('已发布到根目录，请手动移动')
      else toast.success('已发布，索引将在后台更新')
      saved()
    } catch (e) {
      setError(
        knowledgeErrorCode(e) === 'revision_conflict'
          ? '文章已有新版本。请复制草稿，重新打开后合并修改。'
          : knowledgeErrorMessage(e, '发布失败，请稍后重试'),
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close()
      }}
    >
      <DialogContent className="sm:max-w-2xl" onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{draft.id ? '编辑文章' : '写文章'}</DialogTitle>
          <DialogDescription>
            {draft.folder && '保存到 ' + draft.folder + '。'}支持 Markdown。发布后，知识库的所有成员都能阅读。
          </DialogDescription>
        </DialogHeader>
        <Input
          aria-label="文章标题"
          placeholder="文章标题"
          maxLength={120}
          value={value.title}
          onChange={(e) => set({ ...value, title: e.target.value })}
        />
        <Textarea
          className="min-h-48 max-h-[45vh]"
          aria-label="文章正文"
          placeholder="写下问题、处理方法和注意事项…"
          maxLength={200000}
          value={value.content}
          onChange={(e) => set({ ...value, content: e.target.value })}
        />
        {error && <p role="alert">{error}</p>}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button disabled={busy || !value.title.trim() || !value.content.trim()} onClick={() => void publish()}>
            {busy ? '发布中…' : '发布'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function Move({ path, doc, reload }: { path: string; doc: KnowledgeDocument; reload: () => void }) {
  const [open, show] = useState(false)
  const [folder, set] = useState('')
  const [busy, saving] = useState(false)
  const [error, fail] = useState('')
  async function move() {
    saving(true)
    try {
      await knowledgeRequest(path + '/documents/' + doc.id + '/folder', 'PUT', { previous: doc.folder ?? '', folder })
      show(false)
      reload()
    } catch (e) {
      fail(
        knowledgeErrorCode(e) === 'revision_conflict' ? '位置已改变，请刷新后重试。' : knowledgeErrorMessage(e, '移动失败，请检查文件夹名称。'),
      )
    } finally {
      saving(false)
    }
  }
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          fail('')
          set(doc.folder ?? '')
          show(true)
        }}
      >
        移动
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!busy) show(v)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>移动到文件夹</DialogTitle>
            <DialogDescription>输入已有或新文件夹路径，用 / 分层。留空移回根目录。</DialogDescription>
          </DialogHeader>
          <Input
            aria-label="文件夹路径"
            placeholder="工作流程/值班"
            value={folder}
            onChange={(e) => set(e.target.value)}
            maxLength={240}
          />
          {error && <p role="alert">{error}</p>}
          <DialogFooter>
            <Button disabled={busy || folder === (doc.folder ?? '')} onClick={() => void move()}>
              确认移动
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}

export function Reader({
  library,
  libraries,
  back,
  select,
  actions,
  docs,
  children,
  reload,
  lost,
  download,
  remove,
  reloadVersion,
  problem,
  busy,
  stalled,
}: Props) {
  const path = KNOWLEDGE_PATH + '/libraries/' + library.id
  const [tab, setTab] = useState('文档')
  const wikiEnabled = library.wikiEnabled !== false
  useEffect(() => {
    if (!wikiEnabled && (tab === '图谱' || tab === 'Wiki')) setTab('文档')
  }, [wikiEnabled, tab])
  const [wikiPage, readWiki] = useState('')
  const [center, focusGraph] = useState('')
  const [choice, pick] = useState<{ id: string; part: number }>()
  const doc = docs?.find((d) => d.id === choice?.id && d.status !== 'deleting')
  const [article, show] = useState<Article>()
  const [draft, setDraft] = useState<Draft>()
  const [error, fail] = useState('')
  const [retry, refresh] = useState(0)
  const [raw, toggle] = useState(false)
  const open = (id: string, part = 1) => {
    show(undefined)
    fail('')
    toggle(false)
    pick({ id, part })
  }
  const part = choice?.part ?? 1
  useEffect(() => {
    if (!doc) return
    const controller = new AbortController()
    const signal = controller.signal
    fail('')
    async function read(d: KnowledgeDocument) {
      const result =
        !d.web && !d.manual && /\.(txt|md)$/i.test(d.name)
          ? { content: await (await downloadKnowledgeDocument(library.id, d.id, d.name, signal)).blob.text() }
          : await knowledgeRequest<Article>(
              path + '/documents/' + d.id + '/article?page=' + part,
              'GET',
              undefined,
              signal,
            )
      if (!signal.aborted) show(result)
    }
    void read(doc).catch((e) => {
      if (signal.aborted) return
      if (isAccessLostError(e)) lost()
      else fail(knowledgeErrorMessage(e, '无法读取原文，请重试'))
    })
    return () => controller.abort()
  }, [choice, doc?.id, doc?.status, retry, reloadVersion, path, library.id, lost])
  return (
    <>
      <WorkspaceTabs value={tab} onValueChange={value => {
        if (value === '图谱') focusGraph('')
        if (value === 'Wiki') readWiki('')
        setTab(value)
      }} className="min-w-0 gap-4">
        <header className="flex min-w-0 flex-col gap-2 border-b pb-4">
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 lg:flex">
            <div className="flex min-w-0 items-center gap-1">
              <Button type="button" variant="ghost" aria-label="返回知识库" disabled={busy} onClick={back}>
                <LibraryBig aria-hidden />知识库
              </Button>
              <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
              <h1 id="knowledge-library-heading" tabIndex={-1} className="min-w-0 max-w-xs truncate text-lg font-semibold tracking-tight" title={library.name}>
                {library.name}
              </h1>
              {libraries.length > 1 && <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label="切换知识库" disabled={busy}>
                    <ChevronDown aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="max-w-xs">
                  <DropdownMenuRadioGroup value={library.id} onValueChange={select}>
                    {libraries.map(item => <DropdownMenuRadioItem key={item.id} value={item.id}>
                      <span className="truncate" title={item.name}>{item.name}</span>
                      <Badge variant="outline">{item.kind === 'private' ? '个人' : item.canManage ? '可编辑' : '仅查看'}</Badge>
                    </DropdownMenuRadioItem>)}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>}
              {(library.name.length > 10 || (library.description?.length ?? 0) > 40) && <Popover>
                <PopoverTrigger asChild>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label="知识库信息">
                    <Info aria-hidden />
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="flex flex-col gap-2 wrap-anywhere">
                  <h2 className="font-medium">{library.name}</h2>
                  {library.description && <p className="text-sm text-muted-foreground">{library.description}</p>}
                </PopoverContent>
              </Popover>}
            </div>
            <ChevronRight aria-hidden className="hidden size-4 shrink-0 text-muted-foreground lg:block" />
            <TabsList aria-label="知识库内容" className="order-last col-span-2 w-full lg:order-none lg:w-fit lg:shrink-0">
              <TabsTrigger value="文档"><Files aria-hidden />文档</TabsTrigger>
              {wikiEnabled && <TabsTrigger value="Wiki"><BookOpen aria-hidden />Wiki</TabsTrigger>}
              {wikiEnabled && <TabsTrigger value="图谱"><Network aria-hidden />图谱</TabsTrigger>}
              <TabsTrigger value="画廊"><Images aria-hidden />画廊</TabsTrigger>
            </TabsList>
            <div className="flex shrink-0 items-center justify-end gap-2 sm:flex-1">
              {library.kind === 'shared' && <Badge variant="outline">{library.canManage ? '可编辑' : '仅查看'}</Badge>}
              {actions}
            </div>
          </div>
          {library.description && <p className="line-clamp-2 text-sm wrap-anywhere text-muted-foreground">{library.description}</p>}
        </header>
        <TabsContent forceMount value="文档" className="min-w-0 data-[state=inactive]:hidden">
          <Documents
            library={library}
            busy={busy}
            docs={docs}
            problem={problem}
            stalled={stalled}
            open={open}
            download={download}
            remove={remove}
            edit={(folder) => setDraft({ folder, title: '', content: '' })}
            lost={lost}
            reload={reload}
            search={children(open)}
          />
        </TabsContent>
        <TabsContent value="Wiki" className="min-w-0">
          <WikiReader
            writable={library.canManage}
            initial={wikiPage}
            graph={slug => { focusGraph(slug); setTab('图谱') }}
            docs={docs ?? []}
            path={path}
            version={reloadVersion}
            lost={lost}
            open={open}
            back={() => setTab('文档')}
          />
        </TabsContent>
        <TabsContent value="图谱" className="min-w-0">
          <WikiGraph path={path} version={reloadVersion} lost={lost} initial={center}
            read={slug => { readWiki(slug); setTab('Wiki') }} back={() => setTab('文档')} />
        </TabsContent>
        <TabsContent value="画廊" className="min-w-0">
          <Gallery path={path} docs={docs ?? []} version={reloadVersion} lost={lost} open={open} back={() => setTab('文档')} />
        </TabsContent>
      </WorkspaceTabs>
      {doc && (
        <Sheet
          open
          onOpenChange={(v) => {
            if (!v) pick(undefined)
          }}
        >
          <SheetContent className="data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
            <SheetHeader>
              <SheetTitle className="wrap-anywhere pe-8">{doc.name}</SheetTitle>
              <SheetDescription className="wrap-anywhere">
                {doc.folder || '根目录'} ·{' '}
                {doc.searchable && doc.status === 'finalizing'
                  ? '可检索，后台仍在处理'
                  : documentStatusView(doc.status).label}
                {doc.updated && ' · ' + new Date(doc.updated).toLocaleString('zh-CN')}
              </SheetDescription>
            </SheetHeader>
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-auto p-4">
              <div className="flex flex-wrap items-center gap-2">
                {!doc.web && (
                  <Button size="sm" variant="outline" onClick={() => download(doc)}>
                    下载原文
                  </Button>
                )}
                {library.canManage && <Move doc={doc} path={path} reload={reload} />}
                {library.canManage && doc.manual && article?.revision && (
                  <Button
                    size="sm"
                    onClick={() =>
                      setDraft({ id: doc.id, revision: article.revision, title: doc.name, content: article.content })
                    }
                  >
                    编辑文章
                  </Button>
                )}
                {article && (
                  <Button size="sm" variant="ghost" onClick={() => toggle(!raw)}>
                    {raw ? '阅读模式' : '查看文本'}
                  </Button>
                )}
              </div>
              {doc.summary && (
                <section className="flex flex-col gap-1 text-sm">
                  <h3 className="font-medium">摘要</h3>
                  <p className="text-muted-foreground wrap-anywhere">{doc.summary}</p>
                </section>
              )}
              {error ? (
                <p role="alert">
                  {error}{' '}
                  <Button size="sm" variant="outline" onClick={() => refresh((n) => n + 1)}>
                    重试
                  </Button>
                </p>
              ) : !article ? (
                <Skeleton className="h-48" />
              ) : !article.content ? (
                <p>暂无可读内容，请查看解析状态。</p>
              ) : (
                <>
                  <article className="min-w-0 text-sm leading-relaxed wrap-anywhere">
                    {raw || (!doc.manual && /\.txt$/i.test(doc.name)) ? (
                      <div className="whitespace-pre-wrap">{article.content}</div>
                    ) : (
                      <ChatMarkdown text={doc.manual ? article.content : readableImages(article.content)} />
                    )}
                  </article>
                  {(part > 1 || article.more) && (
                    <div className="flex gap-2">
                      <Button size="sm" variant="outline" disabled={part === 1} onClick={() => open(doc.id, part - 1)}>
                        上一段
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!article.more}
                        onClick={() => open(doc.id, part + 1)}
                      >
                        下一段
                      </Button>
                    </div>
                  )}
                </>
              )}
            </div>
          </SheetContent>
        </Sheet>
      )}
      {draft && (
        <Editor
          path={path}
          draft={draft}
          close={() => setDraft(undefined)}
          saved={() => {
            setDraft(undefined)
            refresh((v) => v + 1)
            reload()
          }}
        />
      )}
    </>
  )
}
