import { Fragment, useEffect, useId, useState } from 'react'
import { ChevronDown, ChevronRight, Eye, Files, FolderClosed, FolderOpen, FolderSymlink, LockKeyhole, Plus, Star, UserRound, UserRoundPen, Users } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/spinner'
import { RequiredMark } from '@/components/required-mark'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { Card, CardTitle, CardDescription, CardContent } from '@/components/ui/card'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { EmptyState } from '@/components/layout'
import { IconTile } from '@/components/reui/icon-tile'
import { NameSearch, SortMenu } from './KnowledgeControls'
import { catalogGroups, type CatalogView } from './catalogFlow'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Select, SelectTrigger, SelectContent, SelectValue, SelectItem } from '@/components/ui/select'
import { knowledgeRequest, KNOWLEDGE_PATH, type KnowledgeLibrary, type KnowledgeLibrariesResult } from './memberApi'
import { knowledgeErrorMessage, knowledgeErrorCode } from './memberFlow'

const root = KNOWLEDGE_PATH + '/libraries'
type Refresh = () => Promise<void>
const libraryList = 'flex min-w-0 flex-col gap-(--card-spacing)'
const emptyTitle: Record<string, string> = { 星标: '还没有星标知识库', 共享: '还没有收到共享' }
const emptyHint: Record<string, string> = {
  星标: '点知识库右侧的星号即可标记，离开知识治理后清空。',
  共享: '同事授权后，你就可以在这里查看或编辑资料。',
}

function LibraryRow({ library, refresh, open, starred, toggle }: {
  library: KnowledgeLibrary; refresh: Refresh; open: (id: string) => void; starred: boolean; toggle: () => void
}) {
  const openId = useId()
  const owned = library.kind === 'private'
  const Icon = owned ? FolderClosed : FolderSymlink
  const starLabel = starred ? '取消星标' : '添加星标'
  const AccessIcon = owned ? library.sharedCount ? Users : LockKeyhole : library.canManage ? UserRoundPen : Eye
  const access = owned
    ? library.sharedCount ? '已共享给 ' + library.sharedCount + ' 人' : '仅自己可见'
    : library.canManage ? '可编辑' : '仅查看'
  return <CardContent className="relative grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 @3xl/library:grid-cols-[minmax(0,1fr)_auto_5.75rem] @3xl/library:gap-6">
    <Label htmlFor={openId} aria-hidden title={[library.name, library.description].filter(Boolean).join(' · ')}
      className="absolute inset-x-0 -inset-y-(--card-spacing) cursor-pointer transition-colors hover:bg-muted/50" />
    <div className="pointer-events-none relative flex min-w-0 items-center gap-3">
      <IconTile variant="soft" data-swatch={owned ? 'blue' : library.canManage ? 'teal' : 'violet'} aria-hidden>
        <Icon />
      </IconTile>
      <div className="flex min-w-0 flex-col gap-1">
        <CardTitle className="truncate">{library.name}</CardTitle>
        {library.description && <CardDescription className="truncate">
          {library.description}
        </CardDescription>}
      </div>
    </div>
    <div className="pointer-events-none relative col-span-full row-start-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted-foreground tabular-nums @3xl/library:col-span-1 @3xl/library:row-auto @3xl/library:grid @3xl/library:grid-cols-[6rem_7rem_8rem] @3xl/library:text-sm">
      {library.count !== undefined && <span className="flex items-center gap-1.5">
        <Files aria-hidden className="size-3.5" />{library.count} 份文档
      </span>}
      <span className="col-start-2 flex items-center gap-1.5">
        <AccessIcon aria-hidden className="size-3.5" />{access}
      </span>
      {library.updated && <time className="col-start-3" dateTime={library.updated}>
        {library.updated.slice(0, 10)} 更新
      </time>}
    </div>
    <div className="relative flex items-center justify-end gap-1 justify-self-end">
      {owned && <Share library={library} refresh={refresh} compact />}
      <Button type="button" size="icon-sm" variant="ghost" aria-label={starLabel + ' ' + library.name}
        title={starLabel + '（仅本次访问）'} aria-pressed={starred} onClick={toggle}>
        <Star aria-hidden className={starred ? 'fill-current text-primary' : 'text-muted-foreground'} />
      </Button>
      <Button type="button" id={openId} size="icon-sm" variant="ghost"
        aria-label={'打开 ' + library.name} title={'打开 ' + library.name} onClick={() => open(library.id)}>
        <ChevronRight aria-hidden />
      </Button>
    </div>
  </CardContent>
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
  const scope = view.scope
  const query = view.query.trim()
  const searching = !!query
  const [checked, setChecked] = useState({ scope, query })
  const pendingCheck = checked.scope !== scope || checked.query !== query
  // 先筛选已加载的库。输入停顿后再同步完整授权列表，不打断新建或共享触发的刷新。
  useEffect(() => {
    if (!pendingCheck || refreshing || (!data && !error)) return
    const timer = window.setTimeout(() => {
      setChecked({ scope, query })
      void refresh()
    }, 350)
    return () => window.clearTimeout(timer)
  }, [pendingCheck, scope, query, refreshing, data, error, refresh])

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
      <header className="@container/catalog">
        <h1 id="knowledge-library-heading" tabIndex={-1} className="sr-only">知识库</h1>
        <div className="flex min-w-0 flex-col gap-3 @4xl/catalog:flex-row @4xl/catalog:items-center">
          <ToggleGroup type="single" aria-label="知识库范围" value={view.scope} spacing={1}
            className="max-w-full shrink-0 flex-wrap" onValueChange={scope => { if (scope) update({ ...view, scope }) }}>
            {counts.map(({ name, count }) => (
              <ToggleGroupItem key={name} value={name} aria-label={name + '知识库'} title={name === '星标' ? '仅本次访问有效' : undefined}>
                {name}{data && count > 0 && <span className="hidden text-xs text-muted-foreground tabular-nums @sm/catalog:inline">{count}</span>}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-1 @4xl/catalog:flex-1">
            <div className="min-w-32 flex-1 @4xl/catalog:max-w-56">
              <NameSearch label="搜索知识库" value={view.query} change={query => update({ ...view, query })} />
            </div>
            <div className="flex items-center gap-1">
              <SortMenu label="知识库排序" value={view.sort}
                options={{ 最近更新: '最近更新', 名称升序: '名称升序', 文档数量: '文档数量' }}
                change={sort => update({ ...view, sort })} />
              <Button type="button" disabled={!data} onClick={startCreate}>
                <Plus aria-hidden data-icon="inline-start" />新建知识库
              </Button>
            </div>
          </div>
        </div>
      </header>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>{data ? '刷新失败，显示上次结果' : '知识库列表加载失败'}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => void refresh()}>重试</Button></AlertAction>
        </Alert>
      )}
      {!data && !error && <div role="status" className="flex flex-col gap-3">
        <span className="sr-only">正在加载知识库…</span>
        {[0, 1, 2].map(i => <Skeleton key={i} className="h-20 w-full" />)}
      </div>}
      {data && !sections.length && (pendingCheck || refreshing) && (
        <div role="status" className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner />正在更新知识库…
        </div>
      )}
      {data && !sections.length && !pendingCheck && !refreshing && <EmptyState
        icon={<FolderOpen aria-hidden />}
        title={searching ? '没有匹配的知识库' : emptyTitle[view.scope] ?? '创建你的第一个知识库'}
        desc={searching ? '试试其他名称或简介' : emptyHint[view.scope] ?? '新建后可以上传资料或写文章，默认仅自己可见。'}
        action={searching
          ? <Button type="button" variant="outline" onClick={() => update({ ...view, query: '' })}>清空关键词</Button>
          : emptyTitle[view.scope]
            ? <Button type="button" variant="outline" onClick={() => update({ ...view, scope: '全部' })}>查看全部</Button>
            : <Button type="button" variant="outline" onClick={startCreate}>开始创建</Button>}
      />}
      {sections.length > 0 && <Card className="@container/library min-w-0">{sections.map(([section, items]) => {
        const rows = items.map((library, index) => <Fragment key={library.id}>
          {index > 0 && <Separator />}
          <LibraryRow library={library} open={open} refresh={refresh}
            starred={view.starred.includes(library.id)} toggle={() => toggleStar(library.id)} />
        </Fragment>)
        if (sections.length === 1) return <div key={section} className={libraryList}>{rows}</div>
        const Icon = section === '我创建的' ? UserRound : items[0]?.canManage ? UserRoundPen : Eye
        return <Collapsible key={section} defaultOpen className={libraryList}>
          <CardContent>
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" size="sm" className="group self-start">
                <Icon aria-hidden />{section}<span className="text-muted-foreground tabular-nums">{items.length}</span>
                <ChevronDown aria-hidden className="group-data-[state=closed]:-rotate-90" />
              </Button>
            </CollapsibleTrigger>
          </CardContent>
          <CollapsibleContent className={libraryList}>{rows}</CollapsibleContent>
        </Collapsible>
      })}</Card>}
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
