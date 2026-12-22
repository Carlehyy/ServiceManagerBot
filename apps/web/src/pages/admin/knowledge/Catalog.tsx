import { useEffect, useState } from 'react'
import { BookOpen, Plus, Users } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { RequiredMark } from '@/components/required-mark'
import { Skeleton } from '@/components/ui/skeleton'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardDescription, CardFooter } from '@/components/ui/card'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Input } from '@/components/ui/input'
import { Select, SelectTrigger, SelectContent, SelectValue, SelectItem } from '@/components/ui/select'
import { knowledgeRequest, KNOWLEDGE_PATH, type KnowledgeLibrary, type KnowledgeLibrariesResult } from './memberApi'
import { knowledgeErrorMessage, knowledgeErrorCode } from './memberFlow'

const root = KNOWLEDGE_PATH + '/libraries'
type Refresh = () => Promise<void>
export function Catalog({
  data,
  error,
  refresh,
  open,
}: {
  data: KnowledgeLibrariesResult | null
  error: string
  refresh: Refresh
  open: (id: string) => void
}) {
  const [tab, setTab] = useState('全部知识库')
  const [query, setQuery] = useState('')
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
      setCreating(false)
      setName('')
      setDescription('')
      await refresh()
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
  const owned = data?.owned ?? []
  const shared = data?.shared ?? []
  const groups: Record<string, KnowledgeLibrary[]> = {
    全部知识库: [...owned, ...shared],
    个人知识库: owned,
    共享知识库: shared,
  }
  const visible = groups[tab]!.filter((l) =>
    (l.name + ' ' + (l.description ?? '')).toLowerCase().includes(query.trim().toLowerCase()),
  )
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList aria-label="知识库范围">
            {Object.keys(groups).map((t) => (
              <TabsTrigger key={t} value={t}>
                {t}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <div className="flex min-w-0 items-center gap-2">
          <Input
            aria-label="搜索知识库"
            placeholder="搜索名称或简介"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button
            disabled={!data}
            onClick={() => {
              setProblem('')
              setCreating(true)
            }}
          >
            <Plus />
            新建知识库
          </Button>
        </div>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>知识库列表加载失败</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
          <AlertAction><Button variant="outline" size="sm" onClick={() => void refresh()}>重试</Button></AlertAction>
        </Alert>
      )}
      {!data && !error ? (
        <div role="status" className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          <span className="sr-only">正在加载知识库…</span>
          {[0, 1, 2].map(i => <Skeleton key={i} className="h-36 w-full" />)}
        </div>
      ) : (
        data &&
        (!visible.length ? (
          <Card>
            <CardHeader>
              <CardTitle>
                {query ? '没有匹配的知识库' : tab === '共享知识库' ? '还没有收到共享' : '创建你的第一个知识库'}
              </CardTitle>
              <CardDescription>
                {query
                  ? '试试其他关键词。'
                  : tab === '共享知识库'
                    ? '同事授权后，你就可以在这里查看或编辑资料。'
                    : '新建后可以上传资料或写文章，只有你主动共享后，同事才能看到。'}
              </CardDescription>
            </CardHeader>
            {query && <CardFooter>
              <Button variant="outline" size="sm" onClick={() => setQuery('')}>清除搜索</Button>
            </CardFooter>}
          </Card>
        ) : (
          <div className="grid min-w-0 gap-4 md:grid-cols-2 xl:grid-cols-3">
            {visible.map((l) => (
              <Card
                key={l.id}
                className="relative min-w-0 justify-between transition-colors hover:border-foreground/30"
              >
                <CardHeader className="min-w-0 gap-3">
                  <div className="flex items-center justify-between gap-2">
                    <BookOpen aria-hidden className="size-5" />
                    <Badge variant="outline">
                      {l.kind === 'shared'
                        ? l.canManage
                          ? '可编辑'
                          : '可查看'
                        : l.sharedCount
                          ? '已共享给 ' + l.sharedCount + ' 人'
                          : '仅自己可见'}
                    </Badge>
                  </div>
                  <CardTitle className="wrap-anywhere">{l.name}</CardTitle>
                  <CardDescription className="line-clamp-2 wrap-anywhere">
                    {l.description || '暂无简介'}
                  </CardDescription>
                </CardHeader>
                <CardFooter className="justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    {l.count !== undefined && l.updated
                      ? l.count + ' 份资料 · ' + l.updated.slice(0, 10) + ' 更新'
                      : l.kind === 'private'
                        ? '个人知识库'
                        : '共享知识库'}
                  </span>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={'打开 ' + l.name}
                    className="static after:absolute after:inset-0"
                    onClick={() => open(l.id)}
                  >
                    打开
                  </Button>
                </CardFooter>
              </Card>
            ))}
          </div>
        ))
      )}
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
              <Button type="submit" disabled={!name.trim() || busy}>{busy ? '创建中…' : '创建'}</Button>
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
export function Share({ library, refresh }: { library: KnowledgeLibrary; refresh: Refresh }) {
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
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Users />
        共享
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
              <Button variant="outline" size="sm" onClick={() => setRetry((v) => v + 1)}>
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
                <Button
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
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              取消
            </Button>
            <Button disabled={busy || !state || !!problem} onClick={() => void save()}>
              保存权限
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
