import { Fragment, useEffect, useId, useRef, useState } from 'react'
import { BookOpen, NotebookTabs, ScrollText, Workflow, Check, ChevronRight, Ellipsis, Eye, Files, FolderClosed, FolderOpen, FolderSymlink, LayoutGrid, List, LockKeyhole, LogOut, Pencil, Plus, RotateCcw, Trash2, Star, UserRound, UserRoundPen, Users } from 'lucide-react'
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
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogMedia, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { EmptyState } from '@/components/layout'
import { cn } from '@/lib/utils'
import { IconTile } from '@/components/reui/icon-tile'
import { NameSearch } from './KnowledgeControls'
import { catalogRows, accessOf, accessOptions, type CatalogView } from './catalogFlow'
import { Label } from '@/components/ui/label'
import { Input } from '@/components/ui/input'
import { Select, SelectTrigger, SelectContent, SelectValue, SelectItem } from '@/components/ui/select'
import { knowledgeRequest, KNOWLEDGE_PATH, type KnowledgeLibrary, type KnowledgeLibrariesResult } from './memberApi'
import { knowledgeErrorMessage, knowledgeErrorCode } from './memberFlow'

import { Badge } from '@/components/reui/badge'
import { defaultCategory, isLibraryCategory, libraryCategories, type LibraryCategory } from '../../../../../smbot/src/knowledge/category'

const categoryInfo = {
  专业知识: { icon: BookOpen, color: 'blue', hint: '适合存放业务概念、系统架构和技术原理。' },
  制度规范: { icon: ScrollText, color: 'violet', hint: '适合存放管理制度、审批要求和执行标准。' },
  操作流程: { icon: Workflow, color: 'teal', hint: '适合存放操作手册、值班步骤和应急预案。' },
  实践案例: { icon: NotebookTabs, color: 'amber', hint: '适合存放故障复盘、项目案例和经验总结。' },
  通用资料: { icon: Files, color: 'slate', hint: '适合存放日常资料或暂时不便归类的文档。' },
}

function CategoryLabel({ name }: { name: LibraryCategory }) {
  const { icon: Icon, color } = categoryInfo[name]
  return <><Icon aria-hidden data-swatch={color} />{name}</>
}

const accessIcons = { 我创建的: UserRound, '共享给我 · 可编辑': UserRoundPen, '共享给我 · 仅查看': Eye }

const root = KNOWLEDGE_PATH + '/libraries'
type Refresh = () => Promise<void>
const libraryList = 'flex min-w-0 flex-col gap-(--card-spacing)'

function LibraryTrashDrawer({ data, error, refreshing, refresh, moving, restore }: {
  data: KnowledgeLibrariesResult | null
  error: string
  refreshing: boolean
  refresh: Refresh
  moving: string
  restore: (library: KnowledgeLibrary) => void
}) {
  const title = useRef<HTMLHeadingElement>(null)
  const trash = data?.trash ?? []
  return <Sheet onOpenChange={open => { if (open) void refresh() }}>
    <SheetTrigger asChild><Button type="button" variant="ghost">回收站</Button></SheetTrigger>
    <SheetContent className="overflow-hidden data-[side=right]:w-full data-[side=right]:sm:max-w-md"
      onOpenAutoFocus={event => {
        event.preventDefault()
        title.current?.focus()
      }}>
      <SheetHeader className="shrink-0">
        <SheetTitle ref={title} tabIndex={-1}>回收站</SheetTitle>
        <SheetDescription className="sr-only">已删除的知识库可在 30 天内恢复</SheetDescription>
      </SheetHeader>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-4" aria-busy={refreshing}>
        {error && <Alert variant="destructive">
          <AlertTitle>回收站加载失败</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <AlertAction><Button type="button" size="sm" variant="outline" onClick={() => void refresh()}>重试</Button></AlertAction>
        </Alert>}
        {trash.length ? <ul className="divide-y">
          {trash.map(library => <li key={library.id} className="flex min-w-0 items-center justify-between gap-3 py-3">
            <div className="flex min-w-0 flex-col gap-1">
              <p className="font-medium wrap-anywhere">{library.name}</p>
              {library.remainingDays !== undefined && <time dateTime={library.expiresAt} className="text-xs text-muted-foreground">
                剩余 {library.remainingDays} 天
              </time>}
            </div>
            <Button type="button" size="sm" variant="outline" disabled={!!moving || !!error || !library.trashRevision}
              aria-label={'恢复知识库 ' + library.name} onClick={() => restore(library)}>
              {moving === library.id ? <Spinner data-icon="inline-start" /> : <RotateCcw data-icon="inline-start" aria-hidden />}
              恢复
            </Button>
          </li>)}
        </ul> : !error && (!data || refreshing
          ? <Skeleton role="status" aria-label="正在加载回收站" className="h-16 w-full" />
          : <p className="py-6 text-center text-sm text-muted-foreground">回收站为空</p>)}
      </div>
    </SheetContent>
  </Sheet>
}

function LibraryRow({ library, refresh, open, edit, starred, toggle, remove, card }: {
  remove: () => void; card: boolean
  library: KnowledgeLibrary; refresh: Refresh; open: (id: string) => void; edit: () => void; starred: boolean; toggle: () => void
}) {
  const openId = useId()
  const owned = library.kind === 'private'
  const Icon = owned ? FolderClosed : FolderSymlink
  const starLabel = starred ? '取消星标' : '添加星标'
  const access = accessOf(library)
  const AccessIcon = owned ? library.sharedCount ? Users : LockKeyhole : accessIcons[access]
  const visibility = owned ? library.sharedCount ? '已共享给 ' + library.sharedCount + ' 人' : '仅自己可见' : undefined
  return <CardContent className={cn('relative min-w-0 gap-3', card ? 'flex flex-1 flex-col'
    : 'grid grid-cols-[minmax(0,1fr)_auto] items-center @4xl/library:grid-cols-[minmax(0,1fr)_auto_7.75rem] @4xl/library:gap-6')}>
    <Label htmlFor={openId} aria-hidden title={[library.name, library.description].filter(Boolean).join(' · ')}
      className="absolute inset-x-0 -inset-y-(--card-spacing) cursor-pointer transition-colors hover:bg-muted/50" />
    <div className={cn('pointer-events-none relative flex min-w-0 items-center gap-3', !card && 'col-span-full @lg/library:col-span-1')}>
      <IconTile variant="soft" data-swatch={owned ? 'blue' : library.canManage ? 'teal' : 'violet'} aria-hidden>
        <Icon />
      </IconTile>
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <CardTitle className="line-clamp-2 min-w-0 max-w-full wrap-anywhere">{library.name}</CardTitle>
          <Badge variant="outline"><CategoryLabel name={library.category ?? defaultCategory} /></Badge>
        </div>
        {library.description && <CardDescription className="line-clamp-2 wrap-anywhere @4xl/library:line-clamp-1">
          {library.description}
        </CardDescription>}
      </div>
    </div>
    <div className={cn('pointer-events-none relative flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums',
      !card && 'row-start-2 @lg/library:col-span-full @4xl/library:col-span-1 @4xl/library:row-auto @4xl/library:grid @4xl/library:grid-cols-[6rem_12rem_8rem] @4xl/library:text-sm')}>
      {library.count !== undefined && <span className="flex items-center gap-1.5">
        <Files aria-hidden className="size-3.5" />{library.count} 份文档
      </span>}
      <span className="col-start-2 flex items-center gap-1.5">
        <AccessIcon aria-hidden className="size-3.5" />{visibility ? access + ' · ' + visibility : access}
      </span>
      {library.updated && <time className="col-start-3" dateTime={library.updated}>
        {library.updated.slice(0, 10)} 更新
      </time>}
    </div>
    <div className={cn('relative flex items-center justify-end gap-1', card ? 'mt-auto'
      : 'col-start-2 row-start-2 justify-self-end @lg/library:row-start-1 @4xl/library:col-start-3')}>
      {owned && <Share library={library} refresh={refresh} compact />}
      <Button type="button" size="icon-sm" variant="ghost" aria-label={starLabel + ' ' + library.name}
        title={starLabel} aria-pressed={starred} onClick={toggle}>
        <Star aria-hidden className={starred ? 'fill-current text-primary' : 'text-muted-foreground'} />
      </Button>
      {(owned ? library.infoRevision : library.leaveRevision) && <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="icon-sm" variant="ghost" title="更多操作" aria-label={'更多操作 ' + library.name}>
            <Ellipsis aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {owned ? <>
            <DropdownMenuItem onSelect={edit}><Pencil aria-hidden />编辑知识库</DropdownMenuItem>
            {library.trashRevision && <DropdownMenuItem variant="destructive" onSelect={remove}>
              <Trash2 aria-hidden />删除知识库
            </DropdownMenuItem>}
          </> : <DropdownMenuItem variant="destructive" onSelect={remove}>
            <LogOut aria-hidden />退出共享
          </DropdownMenuItem>}
        </DropdownMenuContent>
      </DropdownMenu>}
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
  const [category, setCategory] = useState<LibraryCategory>(defaultCategory)
  const [formOpen, setFormOpen] = useState(false)
  const [removing, setRemoving] = useState<KnowledgeLibrary | null>(null)
  const [removeError, setRemoveError] = useState('')
  const [moving, setMoving] = useState('')
  const [editing, setEditing] = useState<KnowledgeLibrary | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState('')
  const [layout, setLayout] = useState<'list' | 'cards'>('list')
  const accountId = data?.preferences?.accountId
  const layoutKey = accountId === undefined ? '' : 'knowledge.catalog-layout.' + accountId
  useEffect(() => {
    if (!layoutKey) return
    try {
      setLayout(localStorage.getItem(layoutKey) === 'cards' ? 'cards' : 'list')
    } catch {
      setLayout('list')
    }
  }, [layoutKey])
  function changeLayout(value: string) {
    if (value !== 'list' && value !== 'cards') return
    setLayout(value)
    if (layoutKey) {
      try { localStorage.setItem(layoutKey, value) } catch { /* Storage is optional for the display preference. */ }
    }
  }
  const unchanged = editing && name.trim() === editing.name && category === (editing.category ?? defaultCategory)
    && description.trim() === (editing.description ?? '')
  const leaving = removing?.kind === 'shared'
  const RemoveIcon = leaving ? LogOut : Trash2
  const confirmLabel = leaving ? '确认退出' : '确认删除'
  async function changeLibrary(library: KnowledgeLibrary, action: 'trash' | 'restore' | 'leave') {
    const revision = action === 'leave' ? library.leaveRevision : library.trashRevision
    if (moving || !revision) return
    setRemoveError('')
    setMoving(library.id)
    try {
      await knowledgeRequest(root + '/' + encodeURIComponent(library.id) + '/' + action, 'POST', { revision })
      setRemoving(null)
      const message = action === 'leave' ? '已退出「' + library.name + '」的共享' : '已恢复「' + library.name + '」'
      toast.success(action === 'trash' ? '已移入回收站，30 天内可恢复' : message)
      await refresh()
    } catch (error) {
      const code = knowledgeErrorCode(error)
      if (code === 'not_found' || code === 'revision_conflict') {
        setRemoving(null)
        toast.error('知识库或共享权限已变更，请核对最新列表')
        await refresh()
      } else if (action !== 'restore') {
        setRemoveError(knowledgeErrorMessage(error, action === 'leave' ? '退出失败，请稍后重试' : '删除失败，请稍后重试'))
      } else {
        toast.error(code === 'library_exists' ? '已有同名知识库，请先修改现有库的名称再恢复'
          : knowledgeErrorMessage(error, '操作失败，请稍后重试'))
      }
    } finally {
      setMoving('')
    }
  }
  async function saveLibrary() {
    if (busy || !name.trim() || unchanged) return
    setBusy(true)
    setProblem('')
    try {
      const fields = { name: name.trim(), description: description.trim(), category }
      if (editing) {
        await knowledgeRequest(root + '/' + encodeURIComponent(editing.id), 'PUT', { ...fields, revision: editing.infoRevision })
        await refresh()
        setFormOpen(false)
        toast.success('已更新「' + fields.name + '」')
        return
      }
      await knowledgeRequest(root, 'POST', fields)
      await refresh()
      setFormOpen(false)
      setName('')
      setDescription('')
      update({
        ...view, scope: '全部', query: '',
        access: view.access === '我创建的' ? view.access : '全部权限',
        category: view.category === category ? category : '全部类型',
      })
      toast.success('已创建「' + name.trim() + '」')
    } catch (e) {
      const code = knowledgeErrorCode(e)
      if (editing && code === 'revision_conflict') {
        setProblem('知识库信息已在其他窗口更新，请重新打开编辑窗口后再修改')
        await refresh()
      } else if (code === 'library_exists') {
        setProblem('你已有同名知识库，请换个名称')
      } else {
        setProblem(knowledgeErrorMessage(e, editing ? '保存失败，请稍后重试' : '创建失败，请检查服务配置'))
      }
    } finally {
      setBusy(false)
    }
  }
  const { items } = catalogRows(data, view)
  const { scope, access, category: filterCategory } = view
  const query = view.query.trim()
  const searching = !!query || view.access !== '全部权限' || view.category !== '全部类型'
  const [checked, setChecked] = useState({ scope, query, access, filterCategory })
  const pendingCheck = checked.scope !== scope || checked.query !== query
    || checked.access !== access || checked.filterCategory !== filterCategory
  // 先筛选已加载的库。输入停顿后再同步完整授权列表，不打断新建或共享触发的刷新。
  useEffect(() => {
    if (!pendingCheck || refreshing || (!data && !error)) return
    const timer = window.setTimeout(() => {
      setChecked({ scope, query, access, filterCategory })
      void refresh()
    }, 350)
    return () => window.clearTimeout(timer)
  }, [pendingCheck, scope, query, access, filterCategory, refreshing, data, error, refresh])

  function toggleStar(id: string) {
    const starred = view.starred.includes(id) ? view.starred.filter(value => value !== id) : [...view.starred, id]
    update({ ...view, starred })
  }
  function openForm(library: KnowledgeLibrary | null = null) {
    setProblem('')
    setEditing(library)
    const selected = library ? library.category : view.category
    setCategory(isLibraryCategory(selected) ? selected : defaultCategory)
    setName(library?.name ?? '')
    setDescription(library?.description ?? '')
    setFormOpen(true)
  }
  const cards = layout === 'cards'
  const rows = items.map((library, index) => {
    const row = <LibraryRow library={library} open={open} refresh={refresh} edit={() => openForm(library)}
      remove={() => { setRemoveError(''); setRemoving(library) }}
      starred={view.starred.includes(library.id)} toggle={() => toggleStar(library.id)} card={cards} />
    if (cards) return <Card key={library.id} size="sm" className="min-w-0">{row}</Card>
    return <Fragment key={library.id}>{index > 0 && <Separator />}{row}</Fragment>
  })
  return (
    <>
      <header className="@container/catalog">
        <h1 id="knowledge-library-heading" tabIndex={-1} className="sr-only">知识库</h1>
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 basis-full flex-wrap items-center gap-2 @3xl/catalog:basis-auto">
            <div className="min-w-32 flex-1 basis-full @lg/catalog:max-w-64 @lg/catalog:basis-auto">
              <NameSearch label="搜索知识库" maxLength={240} value={view.query} change={query => update({ ...view, query })} />
            </div>
            <Select value={view.access} onValueChange={access => update({ ...view, access })}>
              <SelectTrigger aria-label="按权限筛选"><SelectValue /></SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectItem value="全部权限">全部权限</SelectItem>
                {accessOptions.map(name => {
                  const Icon = accessIcons[name]
                  return <SelectItem key={name} value={name}><Icon aria-hidden />{name}</SelectItem>
                })}
              </SelectContent>
            </Select>
            <Select value={view.category} onValueChange={category => update({ ...view, category })}>
              <SelectTrigger aria-label="按知识库类型筛选"><SelectValue /></SelectTrigger>
              <SelectContent position="popper" align="start">
                <SelectItem value="全部类型">全部类型</SelectItem>
                {libraryCategories.map(name => (
                  <SelectItem key={name} value={name}><CategoryLabel name={name} /></SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="只看星标" title="只看星标"
              aria-pressed={scope === '星标'} onClick={() => update({ ...view, scope: scope === '星标' ? '全部' : '星标' })}>
              <Star aria-hidden className={scope === '星标' ? 'fill-current text-primary' : undefined} />
            </Button>
          </div>
          <div className="ms-auto flex flex-wrap items-center justify-end gap-1">
            <ToggleGroup type="single" value={layout} onValueChange={changeLayout} variant="outline" spacing={0}
              aria-label="知识库显示方式">
              <ToggleGroupItem type="button" value="list" aria-label="列表展示" title="列表展示"><List aria-hidden /></ToggleGroupItem>
              <ToggleGroupItem type="button" value="cards" aria-label="卡片展示" title="卡片展示"><LayoutGrid aria-hidden /></ToggleGroupItem>
            </ToggleGroup>
            <LibraryTrashDrawer data={data} error={error} refreshing={refreshing} refresh={refresh}
              moving={moving} restore={library => void changeLibrary(library, 'restore')} />
            <Button type="button" disabled={!data} onClick={() => openForm()}>
              <Plus aria-hidden data-icon="inline-start" />新建知识库
            </Button>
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
      {data && !items.length && (pendingCheck || refreshing) && (
        <div role="status" className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
          <Spinner />正在更新知识库…
        </div>
      )}
      {data && !items.length && !pendingCheck && !refreshing && <EmptyState
        icon={<FolderOpen aria-hidden />}
        title={searching ? '没有匹配的知识库' : scope === '星标' ? '还没有星标知识库' : '创建你的第一个知识库'}
        desc={searching ? '试试其他权限、类型或关键词' : scope === '星标'
          ? '点知识库右侧的星号即可标记，之后登录仍可查看。' : '新建后可以上传资料或写文章，默认仅自己可见。'}
        action={searching
          ? <Button type="button" variant="outline" onClick={() => update({ ...view, scope: '全部', access: '全部权限', query: '', category: '全部类型' })}>清除筛选</Button>
          : scope === '星标'
            ? <Button type="button" variant="outline" onClick={() => update({ ...view, scope: '全部' })}>查看全部</Button>
            : <Button type="button" variant="outline" onClick={() => openForm()}>开始创建</Button>}
      />}
      {items.length > 0 && (cards ? (
        <div className="@container/library">
          <div role="region" aria-label="知识库卡片" className="grid min-w-0 gap-3 @lg/library:grid-cols-2 @4xl/library:grid-cols-3">
            {rows}
          </div>
        </div>
      ) : (
        <Card className="@container/library min-w-0">
          <div className={libraryList}>{rows}</div>
        </Card>
      ))}
      <AlertDialog open={!!removing} onOpenChange={next => { if (!next && !moving) setRemoving(null) }}>
        {removing && <AlertDialogContent size="sm" returnFocusTo={() => document.getElementById('knowledge-library-heading')}>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive"><RemoveIcon aria-hidden /></AlertDialogMedia>
            <AlertDialogTitle className="wrap-anywhere">{confirmLabel}「{removing.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              {leaving ? '退出后，你将无法访问该知识库。如需再次访问，请联系共享人重新授权。' : <>
                {removing.count === undefined ? '暂时无法获取文档数量' : '共 ' + removing.count + ' 份文档'}，
                {removing.sharedCount ? '已共享给 ' + removing.sharedCount + ' 人。删除后，协作者将无法访问。' : '仅自己可见。'}
                移入回收站后可在 30 天内恢复，逾期将永久删除。
              </>}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {removeError && <Alert variant="destructive" role="alert">
            <AlertTitle>未能确认{leaving ? '退出' : '删除'}结果</AlertTitle>
            <AlertDescription>{removeError}</AlertDescription>
          </Alert>}
          <AlertDialogFooter>
            <AlertDialogCancel type="button" variant="ghost" disabled={!!moving}>取消</AlertDialogCancel>
            <AlertDialogAction type="button" variant="destructive" disabled={!!moving}
              onClick={event => { event.preventDefault(); void changeLibrary(removing, leaving ? 'leave' : 'trash') }}>
              {moving ? <Spinner data-icon="inline-start" /> : <RemoveIcon aria-hidden data-icon="inline-start" />}{confirmLabel}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>}
      </AlertDialog>
      <Dialog
        open={formOpen}
        onOpenChange={(v) => {
          if (!busy) setFormOpen(v)
        }}
      >
        <DialogContent className="sm:max-w-lg" returnFocusTo={() => document.getElementById('knowledge-library-heading')}>
          <DialogHeader>
            <DialogTitle>{editing ? '编辑知识库' : '新建知识库'}</DialogTitle>
            <DialogDescription>{editing
              ? '修改后，库内文档和共享权限保持不变。'
              : '默认仅自己可见。上传资料后，系统会建立检索索引并自动整理 Wiki。'}</DialogDescription>
          </DialogHeader>
          <form className="flex min-w-0 flex-col gap-4" onSubmit={event => { event.preventDefault(); void saveLibrary() }}>
            <Field>
              <FieldLabel htmlFor="library-name">知识库名称<RequiredMark /></FieldLabel>
              <Input id="library-name" autoFocus required disabled={busy} maxLength={80} value={name}
                placeholder="例如：服务交接手册" onChange={event => { setName(event.target.value); setProblem('') }} />
            </Field>
            <Field>
              <FieldLabel id="category-label">知识库类型<RequiredMark /></FieldLabel>
              <ToggleGroup type="single" aria-labelledby="category-label" value={category} spacing={1} disabled={busy}
                className="w-full flex-wrap" variant="outline" onValueChange={v => { if (isLibraryCategory(v)) setCategory(v) }}>
                {libraryCategories.map(option => <ToggleGroupItem key={option} value={option} aria-label={option} className="flex-1 basis-24 sm:basis-0">
                  {category === option && <Check aria-hidden />}{option}
                </ToggleGroupItem>)}
              </ToggleGroup>
              <p className="text-xs text-muted-foreground">{categoryInfo[category].hint}</p>
            </Field>
            <Field>
              <FieldLabel htmlFor="library-description">简介（选填）</FieldLabel>
              <Input id="library-description" maxLength={240} disabled={busy} value={description}
                placeholder="简要说明收录范围" onChange={event => setDescription(event.target.value)} />
            </Field>
            {problem && <FieldError>{problem}</FieldError>}
            <DialogFooter>
              <Button type="button" variant="ghost" disabled={busy} onClick={() => setFormOpen(false)}>取消</Button>
              <Button type="submit" disabled={!name.trim() || busy || !!unchanged}>
                {busy && <Spinner data-icon="inline-start" />}{editing ? '保存' : '创建'}
              </Button>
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
              <div className="-mx-1 flex max-h-72 flex-col gap-3 overflow-y-auto overscroll-contain px-1 py-1">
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
