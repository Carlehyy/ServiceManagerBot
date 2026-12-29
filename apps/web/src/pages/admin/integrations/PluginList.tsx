import { useCallback, useEffect, useRef, useState } from 'react'
import { Upload, Trash2, Store, RefreshCw, History, Wrench, Search, X } from 'lucide-react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { PluginDetails, PluginIcon, category, type Summary } from './PluginDetails'
import { XiaolubanSettings } from './XiaolubanSettings'
import { toast } from 'sonner'
import { api, ApiError } from '@/lib/api'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { PluginDownload } from './PluginDownload'
import { Badge } from '@/components/reui/badge'
import { PluginMarket, type Entry } from './PluginMarket'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Card, CardHeader, CardTitle, CardFooter, CardDescription } from '@/components/ui/card'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { EmptyState } from '@/components/layout'
import { Info, PluginUpload, typeLabels, pluginRoot as root } from './PluginUpload'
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
type Item = ReturnType<Plugins['view']> & { versions: string[] }
import { Activity, Debug } from './PluginActivity'
export type List = {
  visible: { debug: boolean; history: boolean }
  page: string
  revision: number
  items: (Pick<Item, 'id' | 'source' | 'status' | 'enabled' | 'canEnable'> & {
    canDownload: boolean
    manifest: Summary
  })[]
  item?: Item
  installed?: string
  notice?: string
  username: string
}
const pluginLayout = 'mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-4'
function PluginStatus({ item }: { item: Pick<Item, 'status' | 'enabled' | 'canEnable'> }) {
  const variant = item.status === '连接异常' ? 'destructive-light' : item.canEnable ? 'outline' : 'warning-light'
  return <Badge variant={variant}>{item.status}</Badge>
}
export function PluginList({ username }: { username: string }) {
  const [refreshing, setRefreshing] = useState(false)
  const [group, setGroup] = useState('all')
  const [query, setQuery] = useState('')
  const searchInput = useRef<HTMLInputElement>(null)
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
  const [targetVersion, setTargetVersion] = useState('')
  const [secret, setSecret] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [deleting, setDeleting] = useState<'remove' | 'clear' | 'switch'>()
  const epoch = useRef(0)
  const binding = useRef('')
  const fallback = useRef<HTMLButtonElement>(null)
  const [activity, setActivity] = useState<'debug' | 'history'>()
  const [item, setItem] = useState<Item>()
  const [values, setValues] = useState<Values>({})
  const http = item && 'target' in item.manifest ? item.manifest : undefined
  function populate(next?: Item) {
    setItem(next)
    setTargetVersion(next?.versions[0] ?? '')
    setValues(next && 'target' in next.manifest ? initialFields(next.manifest.fields, next.values) : {})
    setSelected(next?.selected ?? [])
  }
  const [entries, setEntries] = useState<Entry[]>()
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
      open()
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
    setSecret('')
    setError('')
    setDeleting(undefined)
    populate(source?.item)
    setModal(id)
  }
  function reset() {
    setEntries(undefined)
    trigger.current = null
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
      setEntries(undefined)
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
  async function submit(path: string, data?: unknown) {
    if (!list || busy) return
    const n = ++epoch.current
    setRefreshing(false)
    setBusy(true)
    setError('')
    const { page, revision } = list
    try {
      const method = !path || path.endsWith('/check') ? 'POST' : path.includes('/', 1) ? 'PUT' : 'DELETE'
      const result = await api<List>(method, root + path, { page, revision, data })
      if (n !== epoch.current) return
      if (result.page !== page || result.username !== username) throw new ApiError('', 403)
      setList({ ...result, item: undefined })
      setSecret('')
      setDeleting(undefined)
      if (item) populate(result.item)
      if (result.installed) {
        if (modal === 'upload') {
          setEntries(undefined)
        }
        setGroup('all')
        setQuery('')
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
          path.endsWith('/versions')
            ? '已添加新版本，当前版本保持不变'
            : path.endsWith('/version')
              ? '已切换版本，请重新配置并启用'
              : result.installed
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
        <AlertAction><Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={() => void load()}>
          {refreshing && <Spinner data-icon="inline-start" />}重试
        </Button></AlertAction>
      )}
    </Alert>
  )
  if (!list)
    return (
      <div className={pluginLayout}>
        {problem || <Skeleton className="min-h-32" role="status" aria-label="正在加载插件" />}
      </div>
    )
  const groups = [...new Set(list.items.map((i) => category(i.manifest)))]
  const filter = groups.some((g) => g === group) ? group : 'all'
  const search = query.trim().toLowerCase()
  const shown = list.items.filter(({ manifest }) => (filter === 'all' || category(manifest) === filter)
    && (!search || [manifest.name, manifest.description, category(manifest)].some(value => value.toLowerCase().includes(search))))
  const addButton = (
    <Button ref={fallback} disabled={busy} onClick={() => void browse()}>
      {busy ? <Spinner data-icon="inline-start" /> : <Store data-icon="inline-start" />}
      插件市场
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
    <div className={pluginLayout}>
      {settings && <XiaolubanSettings returnFocusTo={() => trigger.current} onClose={closeSettings} />}
      {!modal && problem}
      {entries ? (
        <PluginMarket
          entries={entries}
          items={list.items}
          busy={busy}
          onBack={() => {
            setEntries(undefined)
            open()
            requestAnimationFrame(() => fallback.current?.focus())
          }}
          onManage={(id, button) => {
            trigger.current = button
            void manage(id)
          }}
          onInstall={(entry, button) => {
            trigger.current = button
            void submit('', { market: entry.id, digest: entry.digest })
          }}
        />
      ) : (
        <>
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              {list.items.length > 0 && <InputGroup className="min-w-36 flex-1 sm:w-56">
                <InputGroupInput ref={searchInput} aria-label="搜索我的插件" placeholder="搜索我的插件"
                  maxLength={100} value={query} onChange={event => setQuery(event.target.value)} />
                <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
                {query && <InputGroupAddon align="inline-end">
                  <InputGroupButton type="button" size="icon-xs" aria-label="清空搜索" onClick={() => {
                    setQuery('')
                    searchInput.current?.focus()
                  }}><X aria-hidden /></InputGroupButton>
                </InputGroupAddon>}
              </InputGroup>}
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
                {search || filter !== 'all' ? `${shown.length} 个匹配` : `已安装 ${list.items.length} 个`}
                {shown.length > 0 && ` · ${shown.filter(item => item.enabled).length} 个已启用`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="outline" size="icon" aria-label="刷新插件" title="刷新插件"
                disabled={busy || refreshing} onClick={() => void load()}>
                {refreshing ? <Spinner /> : <RefreshCw aria-hidden />}
              </Button>
              {list.visible.history && (
                <Button variant="outline" disabled={busy} onClick={() => setActivity('history')}>
                  调用记录
                </Button>
              )}
              <Button type="button" variant="outline" disabled={busy || refreshing} aria-haspopup="dialog"
                onClick={event => {
                  trigger.current = event.currentTarget
                  open('upload')
                }}>
                <Upload data-icon="inline-start" aria-hidden />上传插件
              </Button>
              {addButton}
            </div>
          </div>
          {!list.items.length && !error && <EmptyState icon={<Store />} title="还没有安装插件"
            desc="从插件市场选择工具或技能，也可以上传仅自己可用的插件包。" />}
          {shown.length > 0 && <ul
            aria-label="我的插件"
            className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] gap-4"
          >
            {shown.map((i) => {
              const m = i.manifest
              return (
                <li key={i.id} className="flex min-w-0">
                  <Card className="min-w-0 flex-1">
                    <CardHeader className="flex-1">
                      <div className="flex min-w-0 items-start gap-3">
                        <PluginIcon m={m} />
                        <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
                          <div className="flex flex-wrap items-center gap-2">
                            <CardTitle>{m.name}</CardTitle>
                            <Badge variant="outline">{category(m)}</Badge>
                            <PluginStatus item={i} />
                          </div>
                          <CardDescription>{m.description}</CardDescription>
                          <span className="text-xs text-muted-foreground">
                            {i.source === 'market' ? '插件市场' : i.source === 'builtin' ? '平台内置' : '个人上传'} · v
                            {m.version}
                          </span>
                        </div>
                      </div>
                    </CardHeader>
                    <CardFooter className="flex flex-wrap justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Switch
                          aria-label={'允许超级助理使用' + m.name}
                          checked={i.enabled}
                          disabled={busy || !i.canEnable}
                          onCheckedChange={(value) => void submit('/' + i.id + '/enabled', value)}
                        />
                        <span className="text-sm text-muted-foreground">供超级助理使用</span>
                      </div>
                      <div className="flex items-center gap-2">
                        {i.canDownload && <PluginDownload source={{ installation: i.id }} plugin={m} disabled={busy} />}
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={busy}
                          aria-label={'管理' + m.name}
                          onClick={(event) => {
                            trigger.current = event.currentTarget
                            void manage(i.id)
                          }}
                        >
                          {i.canEnable ? '管理' : '配置'}
                        </Button>
                      </div>
                    </CardFooter>
                  </Card>
                </li>
              )
            })}
          </ul>}
          {list.items.length > 0 && search && !shown.length && <EmptyState icon={<Search />} title="没有匹配的插件" desc="试试插件名称、用途或分类。"
            action={<Button type="button" variant="outline" onClick={() => {
              setQuery('')
              setGroup('all')
              searchInput.current?.focus()
            }}>清空筛选</Button>} />}
        </>
      )}
      {modal === 'upload' && (
        <PluginUpload
          session={list}
          busy={busy}
          error={error}
          items={list.items}
          close={() => open()}
          save={(data, id) => void submit(id ? '/' + id + '/versions' : '', data)}
        />
      )}
      <Dialog
        open={!!item}
        onOpenChange={(v) => {
          if (!busy && !v) open()
        }}
      >
        {item && (
          <DialogContent
            returnFocusTo={() =>
              trigger.current?.isConnected
                ? trigger.current
                : (fallback.current ?? document.getElementById('plugin-market-back'))
            }
            className="flex max-h-[85dvh] flex-col overflow-hidden sm:max-w-lg"
          >
            <DialogHeader className="shrink-0">
              <div className="flex min-w-0 items-start gap-3 pr-8">
                <PluginIcon m={item.manifest} />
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
            <div className="-mx-1 flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain px-1 py-1 wrap-anywhere">
              <PluginDetails
                source={item.source}
                manifest={item.manifest}
                writes={item.capabilities.some((c) => c.effect === 'write')}
              />
              {item.versions.length > 1 && (
                <Field>
                  <FieldLabel htmlFor="plugin-version">版本管理</FieldLabel>
                  <div className="flex flex-wrap gap-2">
                    <Select value={targetVersion} disabled={busy || !!dirty} onValueChange={setTargetVersion}>
                      <SelectTrigger id="plugin-version" className="min-w-0 flex-1">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {item.versions.map((version, index) => (
                          <SelectItem key={version} value={version}>
                            v{version}
                            {version === item.manifest.version ? ' · 当前' : index === 0 ? ' · 最新' : ''}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <PluginDownload
                      source={{ installation: item.id }}
                      plugin={item.manifest}
                      versions={[targetVersion]}
                      disabled={busy}
                    />
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy || !!dirty || targetVersion === item.manifest.version}
                      onClick={() => setDeleting('switch')}
                    >
                      切换版本
                    </Button>
                  </div>
                </Field>
              )}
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
            <AlertDialogTitle>
              {deleting === 'switch'
                ? '切换到 v' + targetVersion + '？'
                : deleting === 'clear'
                  ? '清除令牌？'
                  : '卸载插件？'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleting === 'switch'
                ? '切换后将停用插件并清除当前配置、凭据和授权。可切回原版本，配置需重新填写。'
                : deleting === 'clear'
                  ? '清除后插件将停用，再次使用需要重新填写令牌。'
                  : '移除本人的「' + item?.manifest.name + '」、所有个人版本和专属配置，已有聊天和独立连接保留。'}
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
                if (item && deleting === 'switch') void submit('/' + item.id + '/version', targetVersion)
                else if (item)
                  void (deleting === 'clear' ? submit('/' + item.id + '/config', config(true)) : submit('/' + item.id))
              }}
            >
              {deleting === 'switch' ? '确认切换' : deleting === 'clear' ? '清除' : '卸载'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
