import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BookOpen,
  Hammer,
  Plug,
  Trash2,
  Upload,
  Plus,
  Flame,
  Link2,
  QrCode,
  GitFork,
  GraduationCap,
  RefreshCw,
  History,
  Wrench,
} from 'lucide-react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { PluginDetails, category, type Summary } from './PluginDetails'
import { XiaolubanSettings } from './XiaolubanSettings'
import type { MarketManifest } from '../../../../../smbot/src/integrations/plugins/octop'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { IconTile } from '@/components/reui/icon-tile'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardFooter, CardDescription, CardAction } from '@/components/ui/card'
import { Empty, EmptyHeader, EmptyTitle, EmptyDescription, EmptyContent, EmptyMedia } from '@/components/ui/empty'
import { Checkbox } from '@/components/ui/checkbox'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Field, FieldLabel, FieldDescription, FieldError } from '@/components/ui/field'
import { Dialog, DialogTitle, DialogHeader, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import type { Plugins } from '../../../../../smbot/src/integrations/plugins/service'

import { PluginFields, initialFields, validFields } from './PluginFields'
import type { Values } from '../../../../../smbot/src/integrations/plugins/http-contract'
type Item = ReturnType<Plugins['view']>
type Preview = ReturnType<Plugins['inspect']>
import { Activity, Debug } from './PluginActivity'
export type List = {
  visible: { debug: boolean; history: boolean }
  page: string
  revision: number
  items: (Pick<Item, 'id' | 'status' | 'enabled' | 'canEnable'> & {
    manifest: Summary
  })[]
  item?: Item
  installed?: string
  notice?: string
  username: string
}
const root = '/api/admin/integrations/plugins'
const typeLabels = {
  http: 'HTTP 工具',
  'http-skill': 'HTTP 工具与技能',
  skill: '技能',
  mcp: 'MCP 工具',
  'mcp-skill': 'MCP 工具与技能',
  builtin: '内置工具',
  octop: 'Octop 适配工具',
}

const icons = {
  'hot-topics': Flame,
  'short-link': Link2,
  qrcode: QrCode,
  'github-trending': GitFork,
  'arxiv-search': GraduationCap,
}
function PluginIcon({ m, enabled = false }: { m: Summary; enabled?: boolean }) {
  const Icon =
    m.kind === 'octop' && Object.hasOwn(icons, m.id)
      ? icons[m.id as keyof typeof icons]
      : m.kind === 'skill'
        ? BookOpen
        : m.kind === 'builtin'
          ? Hammer
          : Plug
  return (
    <IconTile variant={enabled ? 'soft' : 'outline'} size="sm">
      <Icon aria-hidden />
    </IconTile>
  )
}
function PluginStatus({ item }: { item: List['items'][number] }) {
  return (
    <Badge
      variant={
        item.enabled
          ? 'success-light'
          : item.status === '连接异常'
            ? 'destructive-light'
            : item.canEnable
              ? 'outline'
              : 'warning-light'
      }
    >
      {item.status}
    </Badge>
  )
}
function Info({ entry }: { entry: Item | Preview }) {
  const m = entry.manifest
  return (
    <div className="flex min-w-0 flex-col gap-2 text-sm wrap-anywhere">
      {'digest' in entry && (
        <>
          <p>
            {m.name} · {m.version} · {category(m)} · {typeLabels[m.kind]}
          </p>
          <p className="text-muted-foreground">{m.description}</p>
        </>
      )}
      {'target' in m && (
        <>
          <p>{entry.host ? entry.label + ' · ' + entry.host : '目标不可用 · ' + m.target}</p>
          {'digest' in entry && (
            <p>
              个人配置 ·{' '}
              {m.fields
                .map((f) =>
                  f.type === 'secret' ? (m.auth.scheme === 'bearer' ? '个人访问令牌' : '个人 API Key') : f.label,
                )
                .join('、')}
            </p>
          )}
          {'digest' in entry &&
            m.tools.map((t) => (
              <p key={t.name} className="text-muted-foreground">
                {t.request.method} {t.request.path} · 发送{' '}
                {[
                  ...Object.keys(t.request.pathParams ?? {}),
                  ...Object.keys(t.request.query ?? {}),
                  ...Object.keys(t.request.body ?? {}),
                ].join('、') || '无参数'}{' '}
                · 返回 {Object.values(t.response.fields).join('、')}
              </p>
            ))}
        </>
      )}
      {'digest' in entry &&
        entry.capabilities.map((t) => (
          <p key={t.name}>
            {t.description !== m.description && t.description + ' · '} {t.effect === 'read' ? '查询' : '写入需确认'}
          </p>
        ))}
      {entry.instructions && (!('target' in m) || 'digest' in entry) && (
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="font-medium">技能内容</h3>
          <p className="whitespace-pre-wrap text-muted-foreground">{entry.instructions}</p>
          {'skill' in m && m.skill.requires.length > 0 && <p>依赖工具 {m.skill.requires.join('、')}</p>}
        </div>
      )}
    </div>
  )
}

export function PluginList({ username }: { username: string }) {
  const [refreshing, setRefreshing] = useState(false)
  const [group, setGroup] = useState('all')
  const [settings, setSettings] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const [refresh, setRefresh] = useState(0)
  const closeSettings = useCallback(() => {
    setSettings(false)
    setRefresh((v) => v + 1)
  }, [])
  const [list, setList] = useState<List>()
  const [modal, setModal] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [upload, setUpload] = useState<{ archive: string; preview: Preview }>()
  const [secret, setSecret] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [deleting, setDeleting] = useState<'remove' | 'clear'>()
  const epoch = useRef(0)
  const binding = useRef('')
  const fallback = useRef<HTMLButtonElement>(null)
  const [activity, setActivity] = useState<'debug' | 'history'>()
  const [item, setItem] = useState<Item>()
  const [values, setValues] = useState<Values>({})
  const http = item && 'target' in item.manifest ? item.manifest : undefined
  function populate(next?: Item) {
    setItem(next)
    setValues(next && 'target' in next.manifest ? initialFields(next.manifest.fields, next.values) : {})
    setSelected(next?.selected ?? [])
  }
  type Entry = MarketManifest & { digest: string }
  const [entries, setEntries] = useState<Entry[]>([])
  async function browse() {
    if (!list || busy) return
    const n = ++epoch.current
    setRefreshing(false)
    setBusy(true)
    try {
      const result = await api<Pick<List, 'page' | 'revision'> & { entries: Entry[] }>('GET', root + '/market')
      if (n !== epoch.current) return
      if (result.page !== list.page) throw new ApiError('', 403)
      if (result.revision !== list.revision) throw new ApiError('插件已更新，请刷新', 409)
      setEntries(result.entries)
      open('market')
    } catch (e) {
      if (n === epoch.current) failure(e)
    } finally {
      if (n === epoch.current) setBusy(false)
    }
  }
  async function manage(id: string) {
    if (!list || busy) return
    const n = ++epoch.current
    setRefreshing(false)
    setBusy(true)
    try {
      const result = await api<Pick<List, 'item' | 'page' | 'revision'>>('GET', root + '/' + id)
      if (n !== epoch.current) return
      if (result.page !== list.page) throw new ApiError('', 403)
      if (result.revision !== list.revision) throw new ApiError('插件已更新，请刷新', 409)
      open(id, result)
    } catch (e) {
      if (n === epoch.current) failure(e)
    } finally {
      if (n === epoch.current) setBusy(false)
    }
  }
  function open(id = '', source?: Pick<List, 'item'>) {
    setActivity(undefined)
    setUpload(undefined)
    setSecret('')
    setError('')
    setDeleting(undefined)
    populate(source?.item)
    setModal(id)
  }
  function reset() {
    setSettings(false)
    setRefreshing(false)
    setGroup('all')
    ++epoch.current
    open()
    setList(undefined)
    setBusy(false)
  }
  function failure(e: unknown) {
    if (e instanceof ApiError && [401, 403].includes(e.status)) {
      reset()
      setError('登录已变化，请重新打开页面')
    } else setError(e instanceof ApiError ? e.message : '操作未完成，请刷新重试')
  }
  async function load() {
    setRefreshing(true)
    const n = ++epoch.current
    setError('')
    try {
      const snapshot = await api<List>('GET', root)
      if (n !== epoch.current) return
      if (snapshot.username !== username || (binding.current && binding.current !== snapshot.page))
        throw new ApiError('', 403)
      binding.current = snapshot.page
      setList(snapshot)
      setGroup((current) => (snapshot.items.some((i) => category(i.manifest) === current) ? current : 'all'))
    } catch (e) {
      if (n === epoch.current) failure(e)
    } finally {
      if (n === epoch.current) setRefreshing(false)
    }
  }
  useEffect(() => {
    void load()
    const show = () => {
      if (document.hidden) reset()
      else void load()
    }
    document.addEventListener('visibilitychange', show)
    window.addEventListener('smbot:unauthorized', reset)
    return () => {
      epoch.current++
      document.removeEventListener('visibilitychange', show)
      window.removeEventListener('smbot:unauthorized', reset)
    }
  }, [refresh])
  async function submit(path: string, data?: unknown, file?: File) {
    if (!list || busy) return
    const n = ++epoch.current
    setRefreshing(false)
    setBusy(true)
    setError('')
    const { page, revision } = list
    try {
      if (file) {
        setUpload(undefined)
        if (!file.size || file.size > 262144 || !/\.zip$/i.test(file.name))
          throw new ApiError('请选择不超过 256 KiB 的 ZIP 文件', 400)
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ''
        for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
        const archive = btoa(binary)
        if (n !== epoch.current) return
        const preview = await api<Preview>('POST', root + '/inspect', { page, revision, data: archive })
        if (n === epoch.current) setUpload({ archive, preview })
        return
      }
      const method = !path || path.endsWith('/check') ? 'POST' : path.includes('/', 1) ? 'PUT' : 'DELETE'
      const result = await api<List>(method, root + path, { page, revision, data })
      if (n !== epoch.current) return
      setList({ ...result, item: undefined })
      setSecret('')
      setDeleting(undefined)
      if (item) populate(result.item)
      if (result.installed) {
        trigger.current = null
        setGroup('all')
        open(result.installed, result)
      }
      if (method === 'DELETE') {
        if (!result.items.some((i) => category(i.manifest) === group)) setGroup('all')
        open()
      }
      if (result.notice) setError(result.notice)
      else if (http && path.endsWith('/check')) setError('')
      else
        toast.success(
          result.installed
            ? '已安装，默认关闭'
            : method === 'DELETE'
              ? '已卸载'
              : path.endsWith('/check')
                ? '连接正常'
                : path.endsWith('/config')
                  ? '已保存，请检查连接'
                  : data
                    ? '已启用'
                    : '已停用',
        )
    } catch (e) {
      if (n === epoch.current) {
        if (e instanceof ApiError && e.status === 409) open()
        setDeleting(undefined)
        setSecret('')
        failure(e)
      }
    } finally {
      if (n === epoch.current) setBusy(false)
    }
  }
  const problem = error && (
    <Alert variant="destructive">
      <AlertTitle>插件操作未完成</AlertTitle>
      <AlertDescription>{error}</AlertDescription>
      {!modal && (
        <Button variant="outline" size="sm" onClick={() => void load()}>
          刷新
        </Button>
      )}
    </Alert>
  )
  if (!list) return problem || <Skeleton className="min-h-32" role="status" aria-label="正在加载插件" />
  const groups = [...new Set(list.items.map((i) => category(i.manifest)))]
  const filter = groups.some((g) => g === group) ? group : 'all'
  const shown = list.items.filter((i) => filter === 'all' || category(i.manifest) === filter)
  const addButton = (
    <Button ref={fallback} disabled={busy} onClick={() => void browse()}>
      <Plus data-icon="inline-start" />
      添加插件
    </Button>
  )
  const dirty =
    item &&
    (!!secret ||
      (http && JSON.stringify(values) !== JSON.stringify(initialFields(http.fields, item.values))) ||
      JSON.stringify(item.selected) !== JSON.stringify(selected))
  const canSave =
    item && selected.length > 0 && (secret || item.secretSet) && dirty && (!http || validFields(http.fields, values))
  const config = (clear = false) =>
    http
      ? {
          values,
          selected: clear ? item?.selected : selected,
          targetVersion: item?.targetVersion,
          credentials: {
            [http.auth.field]: clear ? { op: 'clear' } : secret ? { op: 'replace', value: secret } : { op: 'keep' },
          },
        }
      : {
          selected: clear ? item?.selected : selected,
          credential: clear ? 'clear' : secret ? { replace: secret } : 'keep',
        }
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {settings && <XiaolubanSettings returnFocusTo={() => trigger.current} onClose={closeSettings} />}
      {!modal && problem}
      {!list.items.length ? (
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Plug aria-hidden />
            </EmptyMedia>
            <EmptyTitle>还没有安装插件</EmptyTitle>
            <EmptyDescription>添加并启用插件后，超级助理就可以在对话中使用它。</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>{addButton}</EmptyContent>
        </Empty>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {groups.length > 1 && (
              <Select value={filter} onValueChange={setGroup}>
                <SelectTrigger aria-label="筛选插件分类">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">全部分类</SelectItem>
                  {groups.map((g) => (
                    <SelectItem key={g} value={g}>
                      {g}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <p className="text-sm text-muted-foreground" role="status">
              {filter === 'all' ? '已安装' : '当前分类'} {shown.length} 个，已启用{' '}
              {shown.filter((i) => i.enabled).length} 个
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" disabled={busy || refreshing} onClick={() => void load()}>
              {refreshing ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" aria-hidden />}
              刷新
            </Button>
            {list.visible.history && (
              <Button variant="outline" disabled={busy} onClick={() => setActivity('history')}>
                调用记录
              </Button>
            )}
            {addButton}
          </div>
        </div>
      )}
      <ul aria-label="我的插件" className="grid min-w-0 grid-cols-1 gap-4 sm:grid-cols-2">
        {shown.map((i) => {
          const m = i.manifest
          return (
            <li key={i.id} className="flex min-w-0">
              <Card className="min-w-0 flex-1">
                <CardHeader className="flex-1">
                  <div className="flex min-w-0 items-start gap-3">
                    <PluginIcon m={m} enabled={i.enabled} />
                    <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
                      <div className="flex flex-wrap items-center gap-2">
                        <CardTitle>{m.name}</CardTitle>
                        <Badge variant="secondary">{category(m)}</Badge>
                      </div>
                      <CardDescription>{m.description}</CardDescription>
                    </div>
                  </div>
                  <CardAction>
                    <PluginStatus item={i} />
                  </CardAction>
                </CardHeader>
                <CardFooter className="flex flex-wrap justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Switch
                      aria-label={'允许超级助理使用' + m.name}
                      checked={i.enabled}
                      disabled={busy || !i.canEnable}
                      onCheckedChange={(value) => void submit('/' + i.id + '/enabled', value)}
                    />
                    <span className="text-sm">超级助理使用</span>
                  </div>
                  <Button
                    variant="outline"
                    disabled={busy}
                    aria-label={'管理' + m.name}
                    onClick={(event) => {
                      trigger.current = event.currentTarget
                      void manage(i.id)
                    }}
                  >
                    {i.canEnable ? '管理' : '配置'}
                  </Button>
                </CardFooter>
              </Card>
            </li>
          )
        })}
      </ul>
      <Dialog
        open={modal === 'market'}
        onOpenChange={(v) => {
          if (!busy && !v) open()
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>添加插件</DialogTitle>
            <DialogDescription>
              这些 Octop 工具已适配超级助理。安装后仅本人可见，启用后可在对话中调用。
            </DialogDescription>
          </DialogHeader>
          {problem}
          <ul className="flex max-h-[55dvh] flex-col gap-4 overflow-y-auto">
            {entries.map((entry) => {
              const installed = list.items.some((i) => i.manifest.id === entry.id)
              return (
                <li key={entry.id} className="flex items-center justify-between gap-4">
                  <PluginIcon m={entry} />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="flex flex-wrap items-center gap-2 font-medium">
                      {entry.name} <Badge variant="secondary">{category(entry)}</Badge>
                    </span>
                    <p className="text-muted-foreground text-sm">{entry.description}</p>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || installed}
                    aria-label={entry.name + (installed ? '已安装' : '安装')}
                    onClick={() => void submit('', { market: entry.id, digest: entry.digest })}
                  >
                    {installed ? '已安装' : '安装'}
                  </Button>
                </li>
              )
            })}
          </ul>
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => open('upload')}>
              <Upload data-icon="inline-start" />
              上传插件
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={modal === 'upload'}
        onOpenChange={(v) => {
          if (!busy && !v) open()
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>上传插件</DialogTitle>
            <DialogDescription>选择 v1、v2 插件包或目录中对应版本的 Octop 官方 ZIP。</DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor="plugin-zip">插件包</FieldLabel>
            <Input
              type="file"
              id="plugin-zip"
              accept=".zip"
              disabled={busy}
              onChange={(event) => {
                const file = event.target.files?.[0]
                event.target.value = ''
                if (file) void submit('/inspect', undefined, file)
              }}
            />
            <FieldDescription>最多 256 KiB，包含 plugin.json 和可选的 SKILL.md</FieldDescription>
            {error && <FieldError>{error}</FieldError>}
          </Field>
          {upload && <Info entry={upload.preview} />}
          <DialogFooter>
            <Button variant="ghost" disabled={busy} onClick={() => open()}>
              取消
            </Button>
            <Button
              disabled={busy || !upload}
              onClick={() => upload && void submit('', { archive: upload.archive, digest: upload.preview.digest })}
            >
              {busy && <Spinner />}安装
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!item}
        onOpenChange={(v) => {
          if (!busy && !v) open()
        }}
      >
        {item && (
          <DialogContent
            returnFocusTo={() => trigger.current ?? fallback.current}
            className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-lg"
          >
            <DialogHeader className="shrink-0">
              <div className="flex min-w-0 items-start gap-3 pr-8">
                <PluginIcon m={item.manifest} enabled={item.enabled} />
                <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
                  <div className="flex flex-wrap items-center gap-2">
                    <DialogTitle>{item.manifest.name}</DialogTitle>
                    <PluginStatus item={item} />
                  </div>
                  <DialogDescription>{item.manifest.description}</DialogDescription>
                </div>
              </div>
            </DialogHeader>
            <Separator />
            <div className="flex min-h-0 flex-col gap-4 overflow-y-auto wrap-anywhere">
              <PluginDetails manifest={item.manifest} writes={item.capabilities.some((c) => c.effect === 'write')} />
              {item.manifest.kind !== 'octop' && (
                <p className="text-muted-foreground">
                  {typeLabels[item.manifest.kind]}
                  {item.service && ' · ' + item.service}
                  {http && item.canEnable && ' · 已核对本人身份'}
                </p>
              )}
              {((http && list.visible.debug) || list.visible.history) && (
                <div className="flex flex-wrap gap-2">
                  {http && list.visible.debug && (
                    <Button
                      size="sm"
                      disabled={busy || !!dirty || !item.canEnable}
                      variant="outline"
                      onClick={() => setActivity('debug')}
                    >
                      <Wrench data-icon="inline-start" />
                      调试
                    </Button>
                  )}
                  {list.visible.history && (
                    <Button size="sm" disabled={busy} variant="outline" onClick={() => setActivity('history')}>
                      <History data-icon="inline-start" />
                      调用记录
                    </Button>
                  )}
                </div>
              )}
              {(http || item.instructions) && <Info entry={item} />}
              {item.repositories && (
                <p className="text-sm text-muted-foreground">
                  {item.repositories.some((r) => r.name === values.repository && r.write)
                    ? '写入权限在提交时由 GitHub 校验'
                    : '当前仓库仅允许查询'}
                </p>
              )}
              {http && !item.host && (
                <p className="text-sm text-muted-foreground">请联系部署方核对目标和接口权限，暂不能填写凭据。</p>
              )}
              {item.manifest.kind === 'builtin' && (
                <Button
                  variant="outline"
                  onClick={() => {
                    open()
                    setSettings(true)
                  }}
                >
                  管理小鲁班连接
                </Button>
              )}
              {item.status === '服务未配置' && (
                <p className="text-sm text-muted-foreground">部署方尚未设置服务地址，配置完成后即可连接。</p>
              )}
              {item.status === '上游未配置' && (
                <p className="text-sm text-muted-foreground">小鲁班发送服务尚未配置，暂时无法启用。</p>
              )}
              {item.service && item.status !== '服务未配置' && (
                <>
                  <Field>
                    <FieldLabel htmlFor="plugin-secret">
                      {item.credentialLabel}
                      {http && (item.secretSet ? ' · 已设置' : ' · 未设置')}
                    </FieldLabel>
                    <Input
                      id="plugin-secret"
                      type="password"
                      autoComplete="new-password"
                      disabled={busy}
                      value={secret}
                      onChange={(e) => setSecret(e.target.value)}
                      maxLength={4096}
                      placeholder={item.secretSet ? '已保存，留空保留' : '请输入本人的凭据'}
                    />
                    <FieldDescription>修改配置后需重新检查连接并启用</FieldDescription>
                  </Field>
                  {http && (
                    <PluginFields
                      fields={http.fields.map((f) =>
                        f.key === 'repository' && item.repositories
                          ? { ...f, type: 'select', options: item.repositories.map((r) => r.name) }
                          : f,
                      )}
                      values={values}
                      change={(v) => {
                        setValues(v)
                        if (item.repositories && !item.repositories.some((r) => r.name === v.repository && r.write))
                          setSelected(
                            selected.filter((n) => item.capabilities.some((c) => c.name === n && c.effect === 'read')),
                          )
                      }}
                      busy={busy}
                    />
                  )}
                  <Field>
                    <FieldLabel>允许使用的工具</FieldLabel>
                    {item.capabilities.map((tool) => (
                      <div className="flex items-center gap-2" key={tool.name}>
                        <Checkbox
                          id={'plugin-tool-' + tool.name}
                          checked={selected.includes(tool.name)}
                          disabled={
                            busy ||
                            (!!item.repositories &&
                              tool.effect === 'write' &&
                              !item.repositories.some((r) => r.name === values.repository && r.write))
                          }
                          onCheckedChange={(v) =>
                            setSelected((current) =>
                              v ? [...current, tool.name] : current.filter((t) => t !== tool.name),
                            )
                          }
                        />
                        <FieldLabel htmlFor={'plugin-tool-' + tool.name}>
                          {http ? tool.description : tool.name} · {tool.effect === 'read' ? '查询' : '写入需确认'}
                        </FieldLabel>
                      </div>
                    ))}
                    {!selected.length && <FieldError>请至少选择一个工具</FieldError>}
                    {'skill' in item.manifest && item.manifest.skill.requires.some((t) => !selected.includes(t)) && (
                      <FieldDescription>缺少依赖工具，本次只启用所选工具，技能不加载</FieldDescription>
                    )}
                  </Field>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="outline"
                      disabled={busy || !canSave}
                      onClick={() => void submit('/' + item.id + '/config', config())}
                    >
                      保存配置
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy || !item.secretSet || dirty}
                      onClick={() => void submit('/' + item.id + '/check')}
                    >
                      检查连接
                    </Button>
                    {item.secretSet && (
                      <Button variant="ghost" disabled={busy} onClick={() => setDeleting('clear')}>
                        清除令牌
                      </Button>
                    )}
                  </div>
                </>
              )}
              {problem}
            </div>
            <DialogFooter className="shrink-0 flex-row items-center">
              <Button className="mr-auto" variant="ghost" disabled={busy} onClick={() => setDeleting('remove')}>
                <Trash2 data-icon="inline-start" />
                卸载
              </Button>
              <Button variant="outline" disabled={busy} onClick={() => open()}>
                关闭
              </Button>
              <Button
                disabled={busy || !item.canEnable || !!dirty}
                onClick={() => void submit('/' + item.id + '/enabled', !item.enabled)}
              >
                {busy && <Spinner />}
                {item.enabled ? '停用' : '启用'}
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
      {activity === 'history' && (
        <Activity
          list={list}
          id={item?.id}
          close={() => setActivity(undefined)}
          back={(row) => {
            open()
            window.dispatchEvent(new CustomEvent('smbot:plugin-room', { detail: { room: row.room, username } }))
          }}
        />
      )}
      {activity === 'debug' && http && item && (
        <Debug
          list={list}
          id={item.id}
          http={{ ...http, tools: http.tools.filter((t) => item.selected.includes(t.name)) }}
          enabled={item.enabled}
          close={() => setActivity(undefined)}
        />
      )}
      <AlertDialog
        open={!!deleting}
        onOpenChange={(v) => {
          if (!busy && !v) setDeleting(undefined)
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <Trash2 />
            </AlertDialogMedia>
            <AlertDialogTitle>{deleting === 'clear' ? '清除令牌？' : '卸载插件？'}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleting === 'clear'
                ? '清除后插件将停用，再次使用需要重新填写令牌。'
                : '移除本人的「' + item?.manifest.name + '」和专属配置，已有聊天和独立连接保留。'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost" disabled={busy}>
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={busy}
              onClick={(event) => {
                event.preventDefault()
                if (item)
                  void (deleting === 'clear' ? submit('/' + item.id + '/config', config(true)) : submit('/' + item.id))
              }}
            >
              {deleting === 'clear' ? '清除' : '卸载'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
