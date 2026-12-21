import { useEffect, useState, type ReactNode } from 'react'
import { FileText, Folder, FolderOpen, PenLine } from 'lucide-react'
import { hotkeysCoreFeature, syncDataLoaderFeature } from '@headless-tree/core'
import { useTree } from '@headless-tree/react'
import { Tree, TreeItem, TreeItemLabel } from '@/components/reui/tree'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Frame, FramePanel, FrameHeader, FrameTitle } from '@/components/reui/frame'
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

type Wiki = { pages: { slug: string; title: string; content: string }[]; total: number }
type Article = { sources?: string[]; content: string; revision?: number; more?: boolean }
type Draft = { title: string; content: string; id?: string; revision?: number }
type Props = {
  library: KnowledgeLibrary
  upload: () => void
  reloadVersion: number
  blocked: boolean
  problem: string
  docs?: KnowledgeDocument[]
  children: (open: (id: string, part?: number) => void) => ReactNode
  reload: () => void
  lost: () => void
}

type Entry = Pick<KnowledgeDocument, 'name' | 'id' | 'folder'>
type Node = { name: string; children?: string[]; id?: string }

function directory(entries: Entry[]) {
  const rows = new Map<string, Node>([['/', { name: '目录', children: [] }]])
  for (const entry of entries) {
    let parent = '/'
    for (const segment of entry.folder?.split('/').filter(Boolean) ?? []) {
      const key = parent + segment + '/'
      if (!rows.has(key)) {
        rows.set(key, { name: segment, children: [] })
        rows.get(parent)!.children!.push(key)
      }
      parent = key
    }
    const key = 'item:' + entry.id
    rows.set(key, { name: entry.name, id: entry.id })
    rows.get(parent)!.children!.push(key)
  }
  return rows
}

function Contents({ entries, selected, pick }: { entries: Entry[]; selected: string; pick: (id: string) => void }) {
  // The parent remounts this tree only when the directory structure changes.
  const [rows] = useState(() => directory(entries))
  const tree = useTree<Node>({
    rootItemId: '/',
    initialState: { expandedItems: [...rows.keys()].filter((id) => id.startsWith('/')) },
    getItemName: (item) => item.getItemData().name,
    isItemFolder: (item) => !!item.getItemData().children,
    dataLoader: { getItem: (id) => rows.get(id)!, getChildren: (id) => rows.get(id)?.children ?? [] },
    onPrimaryAction: (item) => {
      const id = item.getItemData().id
      if (id) pick(id)
    },
    features: [syncDataLoaderFeature, hotkeysCoreFeature],
  })
  return (
    <Tree tree={tree} indent={14} aria-label="知识库目录">
      {tree.getItems().map((item) => {
        const node = item.getItemData()
        const Icon = node.children ? (item.isExpanded() ? FolderOpen : Folder) : FileText
        return (
          <TreeItem
            key={item.getId()}
            item={item}
            className="min-w-0 text-left"
            title={node.name}
            aria-current={node.id === selected ? 'true' : undefined}
          >
            <TreeItemLabel className={node.id === selected ? 'bg-accent' : undefined}>
              <Icon className="size-4" aria-hidden />
              <span className="min-w-0 flex-1 truncate">{node.name}</span>
            </TreeItemLabel>
          </TreeItem>
        )
      })}
    </Tree>
  )
}

function Editor({ path, draft, close, saved }: { path: string; draft: Draft; close: () => void; saved: () => void }) {
  const [value, set] = useState(draft)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function publish() {
    setBusy(true)
    try {
      await knowledgeRequest(path + '/articles', 'POST', value)
      toast.success('已发布，索引将在后台更新')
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
          <DialogDescription>支持 Markdown。发布后，知识库的所有成员都能阅读。</DialogDescription>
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

export function Reader({ library, docs, children, reload, lost, upload, reloadVersion, blocked, problem }: Props) {
  const path = KNOWLEDGE_PATH + '/libraries/' + library.id
  const [tab, setTab] = useState('文档')
  const wiki = tab === 'Wiki'
  const [list, setList] = useState<Wiki>()
  const [selected, select] = useState('')
  const [page, setPage] = useState(1)
  const [part, setPart] = useState(1)
  const [article, setArticle] = useState<Article>()
  const [draft, setDraft] = useState<Draft>()
  const [error, setError] = useState('')
  const [retry, refresh] = useState(0)
  const doc = wiki ? undefined : docs?.find((d) => d.id === selected && d.status !== 'deleting')
  const entry = list?.pages.find((p) => p.slug === selected)
  const title = wiki ? entry?.title : doc?.name
  function pick(id: string, segment = 1) {
    if (id && id === selected) refresh((v) => v + 1)
    setArticle(undefined)
    select(id)
    setPart(segment)
    setError('')
  }
  useEffect(() => {
    const c = new AbortController()
    const signal = c.signal
    setError('')
    setArticle(undefined)
    async function load() {
      if (wiki) {
        if (!selected) {
          const data = await knowledgeRequest<Wiki>(path + '/wiki', 'POST', { page }, signal)
          if (!signal.aborted) setList(data)
          return
        }
        const data = await knowledgeRequest<Wiki>(path + '/wiki', 'POST', { page, slug: selected }, signal)
        if (!signal.aborted) setArticle(data.pages[0]!)
      } else if (doc) {
        const result =
          !doc.manual && /\.(md|txt)$/i.test(doc.name)
            ? { content: await (await downloadKnowledgeDocument(library.id, doc.id, doc.name, signal)).blob.text() }
            : await knowledgeRequest<Article>(
                path + '/documents/' + doc.id + '/article?page=' + part,
                'GET',
                undefined,
                signal,
              )
        if (!signal.aborted) setArticle(result)
      }
    }
    void load().catch((e) => {
      if (signal.aborted) return
      if (isAccessLostError(e)) lost()
      else setError(knowledgeErrorMessage(e, '暂时无法读取，请稍后重试'))
    })
    return () => c.abort()
  }, [wiki, selected, page, part, retry, doc?.id, doc?.status, reloadVersion, library.id, path, lost])
  const files = docs?.filter((d) => d.status !== 'deleting')
  const entries = wiki
    ? list?.pages.map((p) => ({ id: p.slug, name: p.title }))
    : files?.map(({ id, name, folder }) => ({ id, name, folder }))
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={tab}
          onValueChange={(t) => {
            pick('')
            setTab(t)
            setList(undefined)
            setPage(1)
          }}
        >
          <TabsList>
            {['文档', 'Wiki', '检索与管理'].map((t) => (
              <TabsTrigger key={t} value={t}>
                {t}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex flex-wrap gap-2">
          {tab === '文档' && library.canManage && (
            <Button disabled={blocked} size="sm" onClick={upload}>
              上传资料
            </Button>
          )}
          {!wiki && library.canManage && (
            <Button size="sm" variant="outline" onClick={() => setDraft({ title: '', content: '' })}>
              <PenLine />
              写文章
            </Button>
          )}
          {wiki && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                pick('')
                setList(undefined)
                refresh((v) => v + 1)
              }}
            >
              刷新 Wiki
            </Button>
          )}
        </div>
      </div>
      {wiki && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-muted-foreground" role="status">
            {list?.pages.length ? 'Wiki 由模型整理，关键内容请核对原文。' : list ? '暂无已发布的 Wiki，稍后可刷新。' : ''}
            {files && files.some(d => d.searchable) && `已有 ${files.filter(d => d.searchable).length} 份资料可检索。`}
          </p>
          <Button size="sm" variant="outline" onClick={() => { pick(''); setTab('文档') }}>查看文档</Button>
          <Button size="sm" variant="outline" onClick={() => { pick(''); setTab('检索与管理') }}>查找资料</Button>
        </div>
      )}
      {tab === '文档' && problem && (
        <p role="alert">
          {problem}{' '}
          <Button size="sm" variant="outline" onClick={reload}>
            重试
          </Button>
        </p>
      )}
      {tab === '检索与管理' ? (
        children((id, segment) => {
          setTab('文档')
          pick(id, segment)
        })
      ) : (
        <>
          <div className="grid min-w-0 gap-4 md:grid-cols-[16rem_minmax(0,1fr)]">
            <Frame className="min-w-0">
              <FrameHeader>
                <FrameTitle>目录</FrameTitle>
              </FrameHeader>
              <FramePanel className="flex max-h-80 flex-col gap-3 overflow-auto md:max-h-[65vh]">
                {!!entries?.length && (
                  <Contents key={JSON.stringify(entries)} entries={entries} selected={selected} pick={pick} />
                )}
                {(wiki ? !list : !docs) ? (
                  <p>{error ? '目录不可用' : '正在加载…'}</p>
                ) : (
                  (wiki ? !list?.pages.length : !files?.length) && (
                    <p className="text-sm text-muted-foreground">{wiki ? '还没有已发布的页面' : '还没有资料'}</p>
                  )
                )}
                {wiki && list && list.total > 30 && (
                  <div className="flex gap-2">
                    {[-1, 1].map((n) => (
                      <Button
                        key={n}
                        size="sm"
                        variant="outline"
                        disabled={n < 0 ? page === 1 : page * 30 >= list.total}
                        onClick={() => {
                          pick('')
                          setList(undefined)
                          setPage(page + n)
                        }}
                      >
                        {n < 0 ? '上一页' : '下一页'}
                      </Button>
                    ))}
                  </div>
                )}
              </FramePanel>
            </Frame>
            <Frame className="min-w-0">
              <FrameHeader>
                <FrameTitle className="wrap-anywhere">{title || library.name}</FrameTitle>
              </FrameHeader>
              <FramePanel className="flex min-w-0 flex-col gap-4">
                {error ? (
                  <div role="alert">
                    {error}{' '}
                    <Button size="sm" variant="outline" onClick={() => refresh((v) => v + 1)}>
                      重试
                    </Button>
                  </div>
                ) : !title ? (
                  <p className="text-sm text-muted-foreground">
                    {wiki
                      ? list?.pages.length ? '从目录选择 Wiki 页面阅读。' : '整理 Wiki 需要时间，可以先查看文档。'
                      : files?.length
                        ? '从目录选择文章或文件阅读。'
                        : library.canManage
                          ? '写一篇文章，或上传现有资料，开始积累知识。'
                          : '还没有资料，请等待成员添加。'}
                  </p>
                ) : !article ? (
                  <p>正在读取…</p>
                ) : (
                  <>
                    {!wiki && doc && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">{doc.status === 'finalizing' && doc.searchable ? '可检索，后台仍在处理' : documentStatusView(doc.status).label}</span>
                        {library.canManage && <Move path={path} doc={doc} reload={reload} />}
                        {doc.manual && article.revision && library.canManage && (
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setDraft({
                                id: doc.id,
                                title: doc.name,
                                content: article.content,
                                revision: article.revision,
                              })
                            }
                          >
                            编辑文章
                          </Button>
                        )}
                      </div>
                    )}
                    {wiki &&
                      docs
                        ?.filter((d) => article.sources?.includes(d.id))
                        .map((d) => (
                          <Button
                            key={d.id}
                            size="sm"
                            variant="outline"
                            className="max-w-full"
                            onClick={() => {
                              setTab('文档')
                              pick(d.id)
                            }}
                          >
                            <span className="truncate">来源 · {d.name}</span>
                          </Button>
                        ))}
                    <article className="whitespace-pre-wrap wrap-anywhere text-sm leading-relaxed">
                      {article.content.split(/^(#{1,6} .+)$/gm).map((line, i) =>
                        i % 2 ? (
                          <strong key={i} className="font-semibold">
                            {line.replace(/^#+ /, '')}
                          </strong>
                        ) : (
                          line
                        ),
                      )}
                    </article>
                    {!article.content && <p>尚无可读内容，请查看解析进度。</p>}
                    {(part > 1 || article.more) && (
                      <div className="flex gap-2">
                        <Button variant="outline" disabled={part === 1} onClick={() => setPart(part - 1)}>
                          上一段
                        </Button>
                        <Button variant="outline" disabled={!article.more} onClick={() => setPart(part + 1)}>
                          下一段
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </FramePanel>
            </Frame>
          </div>
        </>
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
