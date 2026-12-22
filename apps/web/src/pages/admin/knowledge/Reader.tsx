import { useEffect, useState, type ReactNode } from 'react'
import { Documents } from './Documents'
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
        knowledgeErrorCode(e) === 'revision_conflict' ? '位置已改变，请刷新后重试。' : '移动失败，请检查文件夹名称。',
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
      <WorkspaceTabs value={tab} onValueChange={setTab} className="min-w-0 gap-4">
        <TabsList aria-label="知识库内容">
          <TabsTrigger value="文档">文档</TabsTrigger>
          <TabsTrigger value="Wiki">Wiki</TabsTrigger>
        </TabsList>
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
            docs={docs ?? []}
            path={path}
            version={reloadVersion}
            lost={lost}
            open={open}
            back={() => setTab('文档')}
          />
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
                      <ChatMarkdown text={article.content} />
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
