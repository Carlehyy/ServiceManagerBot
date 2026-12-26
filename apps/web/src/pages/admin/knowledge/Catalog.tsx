import { useEffect, useId, useState } from 'react'
import { ChevronDown, Eye, Files, FolderClosed, FolderOpen, FolderSymlink, History, LibraryBig, Plus, Star, UserRound, UserRoundPen, Users } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/spinner'
import { RequiredMark } from '@/components/required-mark'
import { Skeleton } from '@/components/ui/skeleton'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { EmptyState } from '@/components/layout'
import { IconTile } from '@/components/reui/icon-tile'
import { NameSearch, RefreshButton, SortMenu } from './KnowledgeControls'
import { catalogGroups, type CatalogView } from './catalogFlow'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Select, SelectTrigger, SelectContent, SelectValue, SelectItem } from '@/components/ui/select'
import { knowledgeRequest, KNOWLEDGE_PATH, type KnowledgeLibrary, type KnowledgeLibrariesResult } from './memberApi'
import { knowledgeErrorMessage, knowledgeErrorCode } from './memberFlow'

const root = KNOWLEDGE_PATH + '/libraries'
type Refresh = () => Promise<void>
const cardGrid = 'grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-4'
const emptyTitle: Record<string, string> = { 星标: '还没有星标知识库', 最近: '还没有访问记录', 共享: '还没有收到共享' }
const emptyHint: Record<string, string> = {
  星标: '点卡片上的星号即可标记，离开知识治理后清空。',
  最近: '这里显示本次打开过的知识库。',
  共享: '同事授权后，你就可以在这里查看或编辑资料。',
}

function LibraryCard({ library, refresh, open, starred, toggle }: {
  library: KnowledgeLibrary; refresh: Refresh; open: (id: string) => void; starred: boolean; toggle: () => void
}) {
  const openId = useId()
  const owned = library.kind === 'private'
  const Icon = owned ? FolderClosed : FolderSymlink
  const starLabel = starred ? '取消星标' : '添加星标'
  return <Card className="relative min-w-0 justify-between transition-colors focus-within:ring-ring hover:ring-ring">
    <Label htmlFor={openId} className="absolute inset-0 cursor-pointer" aria-hidden />
    <CardHeader className="min-w-0 gap-3">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <CardTitle className="flex min-w-0 items-center">
          <IconTile variant="soft" size="sm" data-swatch={owned ? 'blue' : library.canManage ? 'teal' : 'violet'} aria-hidden>
            <Icon />
          </IconTile>
          <Button type="button" id={openId} variant="ghost" className="relative z-10 min-w-0 shrink"
            aria-label={'打开 ' + library.name} title={library.name} onClick={() => open(library.id)}>
            <span className="truncate">{library.name}</span>
          </Button>
        </CardTitle>
        <div className="relative z-10 flex items-center gap-1">
          {owned && <Share library={library} refresh={refresh} compact />}
          <Button type="button" size="icon-sm" variant="ghost" aria-label={starLabel + ' ' + library.name}
            title={starLabel + '（仅本次访问）'} aria-pressed={starred} onClick={toggle}>
            <Star aria-hidden className={starred ? 'fill-current text-primary' : 'text-muted-foreground'} />
          </Button>
        </div>
      </div>
      <CardDescription className="line-clamp-2 wrap-anywhere" title={library.description}>
        {library.description || '暂无简介'}
      </CardDescription>
    </CardHeader>
    <CardContent className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {library.count !== undefined && <span className="flex items-center gap-1 tabular-nums">
          <Files aria-hidden className="size-3.5" />{library.count} 份
        </span>}
        <Badge variant="outline">{owned
          ? library.sharedCount ? '已共享给 ' + library.sharedCount + ' 人' : '仅自己可见'
          : library.canManage ? '可编辑' : '仅查看'}</Badge>
      </div>
      {library.updated && <time dateTime={library.updated} className="text-xs text-muted-foreground tabular-nums">
        {library.updated.slice(0, 10)} 更新
      </time>}
    </CardContent>
  </Card>
}

export function Catalog({
  view, update, refreshing,
  data,
  error,
  refresh,
  open,
}: {
  view: CatalogView
  update: (view: CatalogView) => void
  refreshing: boolean
  data: KnowledgeLibrariesResult | null
  error: string
  refresh: Refresh
  open: (id: string) => void
}) {
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  async function create() {
    if (busy || !name.trim()) return
    setBusy(true)
    setProblem('')
    try {
      const result = await knowledgeRequest<{ id: string }>(root, 'POST', { name, description })
      await refresh()
      setCreating(false)
      setName('')
      setDescription('')
      open(result.id)
    } catch (e) {
      setProblem(
        knowledgeErrorCode(e) === 'library_exists'
          ? '你已有同名知识库，请换个名称'
          : knowledgeErrorMessage(e, '创建失败，请检查服务配置'),
      )
    } finally {
      setBusy(false)
    }
  }
  const { sections, counts } = catalogGroups(data, view)
  const searching = !!view.query.trim()
  function toggleStar(id: string) {
    const starred = view.starred.includes(id) ? view.starred.filter(value => value !== id) : [...view.starred, id]
    update({ ...view, starred })
  }
  function startCreate() {
    setProblem('')
    setCreating(true)
  }
  return (
    <>
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 id="knowledge-library-heading" tabIndex={-1} className="flex items-center gap-2 text-lg font-semibold tracking-tight">
            <LibraryBig aria-hidden className="size-5" />知识库
          </h1>
          <div className="flex items-center gap-1">
            {view.scope !== '最近' && <SortMenu label="知识库排序" value={view.sort}
              options={{ 最近更新: '最近更新', 名称升序: '名称升序', 文档数量: '文档数量' }}
              change={sort => update({ ...view, sort })} />}
            <RefreshButton refreshing={refreshing} refresh={refresh} />
            <Button type="button" disabled={!data} onClick={startCreate}>
              <Plus aria-hidden data-icon="inline-start" />新建知识库
            </Button>
          </div>
        </div>
        <p className="text-sm text-muted-foreground">整理个人资料，与同事共同维护知识库</p>
      </header>
      <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
        <ToggleGroup type="single" aria-label="知识库范围" value={view.scope} spacing={1}
          className="max-w-full flex-wrap" onValueChange={scope => { if (scope) update({ ...view, scope }) }}>
          {counts.map(({ name, count }) => (
            <ToggleGroupItem key={name} value={name} aria-label={name + '知识库'} title={name === '星标' || name === '最近' ? '仅本次访问有效' : undefined}>
              {name}{data && <span className="text-xs text-muted-foreground tabular-nums">{count}</span>}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
        <div className="w-full sm:w-64">
          <NameSearch label="搜索知识库" value={view.query} change={query => update({ ...view, query })} />
        </div>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>知识库列表加载失败</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>重试</Button></AlertAction>
        </Alert>
      )}
      {!data && !error && <div role="status" className={cardGrid}>
        <span className="sr-only">正在加载知识库…</span>
        {[0, 1, 2].map(i => <Skeleton key={i} className="h-36 w-full" />)}
      </div>}
      {data && !sections.length && <EmptyState
        icon={<FolderOpen aria-hidden />}
        title={searching ? '没有匹配的知识库' : emptyTitle[view.scope] ?? '创建你的第一个知识库'}
        desc={searching ? '试试其他名称或简介' : emptyHint[view.scope] ?? '新建后可以上传资料或写文章，默认仅自己可见。'}
        action={searching
          ? <Button type="button" variant="outline" onClick={() => update({ ...view, query: '' })}>清空关键词</Button>
          : emptyTitle[view.scope]
            ? <Button type="button" variant="outline" onClick={() => update({ ...view, scope: '全部' })}>查看全部</Button>
            : <Button type="button" variant="outline" onClick={startCreate}>开始创建</Button>}
      />}
      {sections.map(([section, items]) => {
        const Icon = section === '最近访问' ? History : section === '我创建的' ? UserRound : items[0]?.canManage ? UserRoundPen : Eye
        return <Collapsible key={section} defaultOpen className="flex min-w-0 flex-col gap-3">
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="sm" className="group self-start">
              <Icon aria-hidden />{section}<span className="text-muted-foreground tabular-nums">{items.length}</span>
              <ChevronDown aria-hidden className="group-data-[state=closed]:-rotate-90" />
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent className={cardGrid}>
            {items.map(library => <LibraryCard key={library.id} library={library} open={open} refresh={refresh}
              starred={view.starred.includes(library.id)} toggle={() => toggleStar(library.id)} />)}
          </CollapsibleContent>
        </Collapsible>
      })}
      <Dialog
        open={creating}
        onOpenChange={(v) => {
          if (!busy) setCreating(v)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>新建知识库</DialogTitle>
            <DialogDescription>默认仅自己可见。上传资料后，系统会建立检索索引并自动整理 Wiki。</DialogDescription>
          </DialogHeader>
          <form className="flex min-w-0 flex-col gap-4" onSubmit={event => { event.preventDefault(); void create() }}>
            <Field>
              <FieldLabel htmlFor="library-name">知识库名称<RequiredMark /></FieldLabel>
              <Input id="library-name" autoFocus required disabled={busy} maxLength={80} value={name}
                placeholder="例如：服务交接手册" onChange={event => { setName(event.target.value); setProblem('') }} />
            </Field>
            <Field>
              <FieldLabel htmlFor="library-description">简介（选填）</FieldLabel>
              <Input id="library-description" maxLength={240} disabled={busy} value={description}
                placeholder="简要说明收录范围" onChange={event => setDescription(event.target.value)} />
            </Field>
            {problem && <FieldError>{problem}</FieldError>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setCreating(false)}>取消</Button>
              <Button type="submit" disabled={!name.trim() || busy}>{busy && <Spinner data-icon="inline-start" />}创建</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}

type Access = 'read' | 'manage'
type Sharing = {
  revision: number
  grants: { userId: number; access: Access }[]
  members: { id: number; name: string; username: string }[]
}
export function Share({ library, refresh, compact }: { library: KnowledgeLibrary; refresh: Refresh; compact?: boolean }) {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<Sharing>()
  const [query, setQuery] = useState('')
  const [problem, setProblem] = useState('')
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(0)
  const path = root + '/' + library.id + '/sharing'
  useEffect(() => {
    if (!open) return
    const ctrl = new AbortController()
    setState(undefined)
    setProblem('')
    setQuery('')
    void knowledgeRequest<Sharing>(path, 'GET', undefined, ctrl.signal)
      .then((s) => {
        if (!ctrl.signal.aborted) setState(s)
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setProblem('无法加载成员')
      })
    return () => ctrl.abort()
  }, [open, path, retry])
  async function save() {
    if (!state) return
    setBusy(true)
    try {
      await knowledgeRequest(path, 'PUT', { revision: state.revision, grants: state.grants })
      setOpen(false)
      toast.success(state.grants.length ? '共享权限已更新' : '已停止共享')
      await refresh()
    } catch (e) {
      setProblem(
        knowledgeErrorCode(e) === 'revision_conflict'
          ? '其他窗口已修改权限，请重新加载'
          : knowledgeErrorMessage(e, '保存失败'),
      )
    } finally {
      setBusy(false)
    }
  }
  const members = state?.members
    .filter((m) => (m.name + ' ' + m.username).includes(query.trim()))
    .sort(
      (a, b) =>
        Number(state.grants.some((g) => g.userId === b.id)) - Number(state.grants.some((g) => g.userId === a.id)),
    )
  return (
    <>
      <Button type="button" variant={compact ? 'ghost' : 'outline'} size={compact ? 'icon-sm' : 'default'}
        title="共享" aria-label={compact ? '共享 ' + library.name : '共享'} onClick={() => setOpen(true)}>
        <Users aria-hidden />
        {!compact && '共享'}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!busy) setOpen(v)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="wrap-anywhere">共享「{library.name}」</DialogTitle>
            <DialogDescription>授权范围包含已有和后续新增的资料。可编辑成员也可以删除资料。</DialogDescription>
          </DialogHeader>
          {problem ? (
            <div role="alert">
              {problem}{' '}
              <Button type="button" variant="outline" size="sm" onClick={() => setRetry((v) => v + 1)}>
                重新加载
              </Button>
            </div>
          ) : !state ? (
            <p>正在加载成员…</p>
          ) : (
            <>
              <Input
                aria-label="搜索成员"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索姓名或账号"
              />
              <div className="flex max-h-72 flex-col gap-3 overflow-y-auto">
                {members?.map((m) => (
                  <div key={m.id} className="flex items-center justify-between gap-2">
                    <span className="truncate">
                      {m.name} · {m.username}
                    </span>
                    <Select
                      disabled={busy}
                      value={state.grants.find((g) => g.userId === m.id)?.access ?? 'none'}
                      onValueChange={(v) => {
                        const grants = state.grants.filter((g) => g.userId !== m.id)
                        if (v === 'read' || v === 'manage') grants.push({ userId: m.id, access: v })
                        setState({ ...state, grants })
                      }}
                    >
                      <SelectTrigger aria-label={m.username + ' 权限'}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">无权限</SelectItem>
                        <SelectItem value="read">可查看</SelectItem>
                        <SelectItem value="manage">可编辑</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                ))}
                {!members?.length && <p>没有匹配的成员</p>}
              </div>
              {state.grants.some((g) => !state.members.some((m) => m.id === g.userId)) && (
                <Button type="button"
                  variant="outline"
                  onClick={() =>
                    setState({
                      ...state,
                      grants: state.grants.filter((g) => state.members.some((m) => m.id === g.userId)),
                    })
                  }
                >
                  移除已停用成员
                </Button>
              )}
            </>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button type="button" disabled={busy || !state || !!problem} onClick={() => void save()}>
              保存权限
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
