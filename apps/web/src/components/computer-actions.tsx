import { useEffect, useEffectEvent, useRef, useState } from 'react'
import { api } from '@/lib/api'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldLabel, FieldDescription, FieldGroup } from '@/components/ui/field'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { Select, SelectContent, SelectTrigger, SelectItem, SelectValue } from '@/components/ui/select'
import { Badge } from '@/components/reui/badge'
import type { Card as Job, Device, Operation, Policy } from '../../../smbot/src/personal-assistant/computers'
import type { ComputerResult } from '../../../smbot/src/agent/acp/computer'

const request = <T,>(control: object, username?: string) =>
  api<T>('POST', '/api/personal-assistant', { action: 'computers', control, username })
const label = {
  command: '运行命令',
  list: '浏览目录',
  read: '读取文本',
  download: '取回文件',
  upload: '发送文件',
  system: '系统信息',
}
const status = {
  running: '进行中',
  succeeded: '已完成',
  cancelled: '已取消',
  unknown: '结果未知',
  busy: '电脑正忙',
  failed: '失败',
  timeout: '超时',
  denied: '无法访问，请检查路径、权限或文件大小',
  conflict: '已有同名文件，请另存',
  changed: '原件已变化，请重新取回',
}
const deviceState: Record<string, string> = { online: '在线', offline: '离线', upgrade: '需升级', revoked: '已撤销' }
function ErrorText({ message }: { message: string }) {
  return message ? (
    <Alert variant="destructive">
      <AlertTitle>操作未完成</AlertTitle>
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  ) : null
}
export function useComputerHosts(active: boolean, hostIds: string) {
  const [hosts, set] = useState<string[]>([])
  useEffect(() => {
    let live = true
    if (active && hostIds)
      void request<Device[]>({ op: 'devices' })
        .then((items) => {
          if (live) set(items.filter((d) => d.state !== 'revoked').map((d) => d.id))
        })
        .catch(() => {
          if (live) set([])
        })
    return () => {
      live = false
    }
  }, [active, hostIds])
  return hosts
}
export function ComputerPolicy({
  host,
  name,
  close,
  username,
}: {
  host: string
  name: string
  close: () => void
  username?: string
}) {
  const [policy, set] = useState<Policy>()
  const [exclude, change] = useState('')
  const [error, fail] = useState('')
  const [busy, pending] = useState(false)
  useEffect(() => {
    void request<Policy>({ op: 'settings', host }, username)
      .then((v) => {
        set(v)
        change(v.exclude.join('\n'))
      })
      .catch((e) => fail(e.message))
  }, [host, username])
  async function save() {
    pending(true)
    try {
      await request(
        {
          op: 'save',
          policy: {
            ...policy,
            exclude: exclude
              .split('\n')
              .map((s) => s.trim())
              .filter(Boolean),
            inbox: policy?.inbox?.trim() || undefined,
          },
        },
        username,
      )
      close()
    } catch (e) {
      fail((e as Error).message)
    } finally {
      pending(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o && !busy) close()
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>超级助理权限</DialogTitle>
          <DialogDescription className="wrap-anywhere">{name} · 只对当前配对生效</DialogDescription>
        </DialogHeader>
        <ErrorText message={error} />
        {!policy ? (
          !error && <Skeleton className="h-24" />
        ) : (
          <FieldGroup>
            <Field orientation="horizontal">
              <Switch id="pc-full" checked={!!policy.full} onCheckedChange={(full) => set({ ...policy, full })} />
              <FieldLabel htmlFor="pc-full">完全控制</FieldLabel>
            </Field>
            <FieldDescription>允许你的超级助理读写文件，并以当前系统账号自动执行任务所需的命令。关闭后，新命令需要确认。</FieldDescription>
            {!policy.full && <>
              <Field orientation="horizontal">
                <Switch id="pc-read" checked={policy.read} onCheckedChange={(read) => set({ ...policy, read })} />
                <FieldLabel htmlFor="pc-read">允许浏览、读取及取回文件</FieldLabel>
              </Field>
              <Field orientation="horizontal">
                <Switch id="pc-system" checked={policy.system} onCheckedChange={(system) => set({ ...policy, system })} />
                <FieldLabel htmlFor="pc-system">允许查询系统信息</FieldLabel>
              </Field>
            </>}
            <Field>
              <FieldLabel htmlFor="pc-exclude">排除目录</FieldLabel>
              <Textarea
                id="pc-exclude"
                value={exclude}
                onChange={(e) => change(e.target.value)}
                placeholder="每行一个完整目录"
              />
              <FieldDescription>仅约束文件工具。命令仍可访问系统账号有权访问的目录。</FieldDescription>
            </Field>
            {!policy.full && <Field>
              <FieldLabel htmlFor="pc-inbox">免确认接收目录</FieldLabel>
              <Input
                id="pc-inbox"
                value={policy.inbox ?? ''}
                onChange={(e) => set({ ...policy, inbox: e.target.value })}
              />
              <FieldDescription>仅允许在此目录新建文件，留空时逐次确认。</FieldDescription>
            </Field>}
          </FieldGroup>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={close}>
            取消
          </Button>
          <Button type="button" disabled={!policy || busy} onClick={save}>
            {busy && <Spinner data-icon="inline-start" />}保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const chunk = 256 * 1024
function encoded(bytes: Uint8Array) {
  let text = ''
  for (let n = 0; n < bytes.length; n += 8192) text += String.fromCharCode(...bytes.subarray(n, n + 8192))
  return btoa(text)
}
async function download(j: Job, username: string) {
  const parts: ArrayBuffer[] = []
  let offset = 0
  do {
    const r = await request<ComputerResult>({ op: 'fetch', id: j.id, offset }, username)
    if (r.state !== 'succeeded' || r.data === undefined || r.size !== j.bytes || r.version !== j.result?.version)
      throw Error('原件无法读取或已变化，请重新取回')
    const bytes = Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0))
    if (bytes.length !== Math.min(chunk, r.size! - offset)) throw Error('文件不完整，请重新取回')
    parts.push(bytes.buffer)
    offset += bytes.length
  } while (offset < j.bytes!)
  const url = URL.createObjectURL(new Blob(parts, { type: 'application/octet-stream' }))
  const anchor = document.createElement('a')
  anchor.download = j.name!
  anchor.href = url
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 60000)
}

export function ComputerCards({
  ids,
  username,
  readOnly = false,
  ticket,
  onComplete,
}: {
  ticket?: string
  onComplete?: (ticket: string) => void
  ids: string[]
  username: string
  readOnly?: boolean
}) {
  const [cards, set] = useState<Job[]>()
  const [busy, pending] = useState(false)
  const [error, fail] = useState('')
  const [policy, manage] = useState<Device>()
  const [remember, grant] = useState<string[]>([])
  const [skip, omit] = useState<string[]>([])
  const [names, rename] = useState<Record<string, string>>({})
  const [more, expand] = useState<string[]>([])
  const key = ids.join(',')
  const attempted = useRef<string | undefined>(undefined)
  const complete = useEffectEvent((id: string) => onComplete?.(id))
  const done = cards?.length === ids.length && cards.every((c, i) =>
    c.id === ids[i] && (c.repair?.retry || (c.result?.state === 'succeeded' && !c.result.truncated &&
      (c.action.op !== 'command' || c.result.code === 0))),
  )
  useEffect(() => {
    if (!ticket || busy || error || readOnly || !done || attempted.current === ticket) return
    attempted.current = ticket
    complete(ticket)
  }, [ticket, busy, error, readOnly, done])

  useEffect(() => {
    let active = true
    let timer: number
    async function tick() {
      try {
        const data = await request<Job[]>({ op: 'cards', ids: key.split(',') }, username)
        if (active) {
          set(data)
          if (data.length !== key.split(',').length) fail('部分操作已过期或授权已变化，请重新发起。')
          if (data.some((j) => j.result?.state === 'running')) timer = window.setTimeout(tick, 1300)
        }
      } catch (e) {
        if (active) {
          set(undefined)
          fail((e as Error).message)
        }
      }
    }
    if (!busy) void tick()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [key, username, busy])
  async function act(fn: () => Promise<unknown>) {
    if (busy) return
    pending(true)
    fail('')
    try {
      await fn()
    } catch (e) {
      fail((e as Error).message)
    } finally {
      pending(false)
    }
  }
  function update(v: Job) {
    set((old) => old?.map((j) => (j.id === v.id ? v : j)))
  }
  async function attach(j: Job, file: File) {
    if (file.size > 32 * 1024 * 1024) throw Error('文件不能超过 32 MiB')
    for (let offset = 0; offset < file.size || offset === 0; offset += chunk) {
      const data = encoded(new Uint8Array(await file.slice(offset, offset + chunk).arrayBuffer()))
      update(await request<Job>({ op: 'attach', id: j.id, name: file.name, size: file.size, offset, data }, username))
    }
  }
  const waiting =
    cards?.filter((c) => !c.result && c.ready && !(readOnly && ['upload', 'command'].includes(c.action.op))) ?? []
  const selected = waiting.filter((j) => !skip.includes(j.id))
  async function confirm(authorize = false) {
    const results = await Promise.allSettled(
      selected.map(async (j) =>
        update(await request<Job>(authorize ? { op: 'authorize', id: j.id } : { op: 'confirm', id: j.id, remember: remember.includes(j.id) }, username)),
      ),
    )
    if (results.some((r) => r.status === 'rejected')) throw Error('部分操作未能核实，请按电脑分别检查结果。')
  }
  const canAuthorize = !readOnly && selected.length > 0 && selected.every(j => !j.full) &&
    new Set(selected.map(j => j.device.id)).size === selected.length
  if (!cards && !error) return <Skeleton className="h-16" />
  return (
    <div className="flex min-w-0 flex-col gap-2" aria-live="polite">
      <ErrorText message={error} />
      {policy && (
        <ComputerPolicy username={username} host={policy.id} name={policy.name} close={() => manage(undefined)} />
      )}
      {cards && (
        <Card size="sm" className="min-w-0">
          <CardHeader>
            <CardTitle>电脑操作</CardTitle>
          </CardHeader>
          <CardContent className="flex min-w-0 flex-col gap-4">
            {cards.map((j) => {
              const a = j.action,
                r = j.result
              const canWrite = !readOnly || !['command', 'upload'].includes(a.op)
              return (
                <section key={j.id} className="flex min-w-0 flex-col gap-2 wrap-anywhere">
                  <div className="flex flex-wrap items-center gap-2">
                    {waiting.length > 1 && waiting.includes(j) && (
                      <Checkbox
                        aria-label={'选择' + j.device.name}
                        checked={!skip.includes(j.id)}
                        onCheckedChange={(v) => omit(v ? skip.filter((k) => k !== j.id) : [...skip, j.id])}
                      />
                    )}
                    <span className="font-medium">
                      {j.device.name} · {j.probe ? '环境检查' : label[a.op]}
                      {cards.some((x) => x.device.id !== j.device.id && x.device.name === j.device.name) &&
                        ' · ' + j.device.id}
                    </span>
                    <Badge
                      variant={
                        !r
                          ? 'warning-light'
                          : r.state === 'succeeded'
                            ? 'success-light'
                            : r.state === 'running'
                              ? 'info-light'
                              : 'outline'
                      }
                    >
                      {r ? status[r.state] : j.ready ? '待确认' : '待选文件'}
                    </Badge>
                    <Button type="button" variant="ghost" size="sm" onClick={() => manage(j.device)}>
                      权限
                    </Button>
                  </div>
                  {j.repair && (
                    <p className="text-sm text-muted-foreground">
                      {j.repair.retry ? '可自动修正' : '已停止'} · {j.repair.reason}
                    </p>
                  )}
                  {a.op === 'command' ? (
                    <>
                      <span className="text-muted-foreground">
                        {j.device.os === 'windows' ? 'PowerShell' : 'sh'} · {a.cwd}
                      </span>
                      <pre dir="ltr" className="whitespace-pre-wrap wrap-anywhere">
                        {a.command}
                      </pre>
                      {!r && <p>命令以电脑当前用户身份运行，也可能访问文件工具的排除目录。</p>}
                    </>
                  ) : (
                    'path' in a && <p className="font-mono">{a.path}</p>
                  )}
                  {j.name && (
                    <p>
                      {j.name} · {j.bytes} 字节
                    </p>
                  )}
                  {j.recovered && r && !r.output && <p>按原任务编号核对，详细输出可能已过期。</p>}
                  {a.op === 'upload' && r?.state === 'conflict' && canWrite && (
                    <Field>
                      <FieldLabel htmlFor={'rename-' + j.id}>另存文件名</FieldLabel>
                      <Input
                        id={'rename-' + j.id}
                        value={names[j.id] ?? ''}
                        onChange={(e) => rename({ ...names, [j.id]: e.target.value })}
                      />
                      <Button
                        type="button"
                        variant="outline"
                        disabled={busy || !names[j.id]}
                        onClick={() =>
                          act(async () =>
                            update(await request<Job>({ op: 'rename', id: j.id, name: names[j.id] }, username)),
                          )
                        }
                      >
                        {j.full ? '改名并发送' : '更新预览'}
                      </Button>
                    </Field>
                  )}
                  {a.op === 'upload' && !j.ready && !r && canWrite && (
                    <>
                      <p>
                        {j.auto ? '选择后立即发送到已授权目录' : '选择文件后核对目的地，同名时需另存'} · 最多 32 MiB
                      </p>
                      <Input
                        type="file"
                        aria-label="选择发送文件"
                        disabled={busy}
                        onChange={(e) => {
                          const f = e.target.files?.[0]
                          if (f) void act(() => attach(j, f))
                        }}
                      />
                      {busy && <span>已传输 {j.progress ?? 0} 字节</span>}
                    </>
                  )}
                  {!r && !canAuthorize && !['command', 'upload'].includes(a.op) && (
                    <Field orientation="horizontal">
                      <Checkbox
                        id={'remember-' + j.id}
                        checked={remember.includes(j.id)}
                        onCheckedChange={(v) => grant(v ? [...remember, j.id] : remember.filter((i) => i !== j.id))}
                      />
                      <FieldLabel htmlFor={'remember-' + j.id}>
                        {a.op === 'system' ? '允许以后查询系统信息' : '允许以后浏览、读取和取回此电脑的文件'}
                      </FieldLabel>
                    </Field>
                  )}
                  {r?.code != null && <p>退出码 {r.code}</p>}
                  {r?.output && (
                    <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere">
                      {r.output}
                      {r.truncated && '…（已截断）'}
                    </pre>
                  )}
                  {r?.entries && a.op === 'list' && (
                    <div className="flex max-h-64 flex-col gap-1 overflow-auto">
                      {!r.entries.length && <span>本页没有可见文件</span>}
                      {r.entries.map((e) => (
                        <div key={e.name} className="flex items-center justify-between gap-2">
                          <span className="min-w-0 wrap-anywhere">
                            {e.name}
                            {!e.directory && ' · ' + e.size + ' 字节'}
                          </span>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={busy}
                            onClick={() =>
                              act(() =>
                                prepare({
                                  host: a.host,
                                  op: e.directory ? 'list' : 'download',
                                  path: a.path.replace(/[\\/]$/, '') + '/' + e.name,
                                  offset: 0,
                                } as Operation),
                              )
                            }
                          >
                            {e.directory ? '打开' : '取回'}
                          </Button>
                        </div>
                      ))}
                      {r.more && (
                        <Button
                          type="button"
                          variant="outline"
                          disabled={busy}
                          onClick={() => act(() => prepare({ ...a, offset: a.offset + 100 }))}
                        >
                          下一页
                        </Button>
                      )}
                    </div>
                  )}
                  {a.op === 'download' && r?.state === 'succeeded' && (
                    <Button
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => act(() => download(j, username))}
                    >
                      下载原件
                    </Button>
                  )}
                  {a.op === 'upload' && busy && (!r || r.state === 'running') && (
                    <Button
                      type="button"
                      variant="ghost"
                      onClick={() =>
                        void request<Job>({ op: 'cancel', id: j.id }, username)
                          .then(update)
                          .catch((e) => fail(e.message))
                      }
                    >
                      取消发送
                    </Button>
                  )}
                  {(!r ||
                    r.state === 'conflict' ||
                    (a.op === 'command' && (r.state === 'running' || r.state === 'unknown'))) && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      onClick={() => act(async () => update(await request<Job>({ op: 'cancel', id: j.id }, username)))}
                    >
                      {r && a.op === 'command' ? '停止' : '取消'}
                    </Button>
                  )}
                </section>
              )
            })}
            {waiting.length > 0 && (
              <>
              {canAuthorize && <>
                <p className="text-sm text-muted-foreground">授权后，你的超级助理可在所选电脑上读写文件，自动生成并执行命令，无需逐条确认。可在「我的电脑」撤销。</p>
                <Button type="button" disabled={busy} onClick={() => act(() => confirm(true))}>授权并执行</Button>
              </>}
              <Button type="button" variant={canAuthorize ? 'outline' : 'default'} disabled={busy || !selected.length} onClick={() => act(() => confirm())}>
                {busy && <Spinner data-icon="inline-start" />}{canAuthorize ? '仅执行本次' : '确认执行'}
                {waiting.length > 1 ? ' · ' + selected.length + ' 台' : ''}
              </Button>
              </>
            )}
            {cards.some((j) => j.result?.state === 'unknown') && (
              <Button type="button" variant="outline" disabled={busy} onClick={() => act(async () => {})}>
                重新核对
              </Button>
            )}
          </CardContent>
        </Card>
      )}
      {more.length > 0 && <ComputerCards key={more.join()} ids={more} username={username} readOnly={readOnly} />}
    </div>
  )
  async function prepare(action: Operation) {
    const actions = [action.op === 'download' ? { op: action.op, host: action.host, path: action.path } : action]
    expand((await request<Job[]>({ op: 'prepare', actions }, username)).map((j) => j.id))
  }
}

export function ComputerDialog({
  username,
  readOnly,
  chooseTargets,
  close,
}: {
  chooseTargets: (prefix: string) => void
  username: string
  readOnly: boolean
  close: () => void
}) {
  const [devices, set] = useState<Device[]>()
  const [selected, choose] = useState<string[]>([])
  const [manual, setManual] = useState(false)
  const [op, select] = useState<Operation['op']>('list')
  const [path, edit] = useState('~')
  const [command, write] = useState('')
  const [ids, show] = useState<string[]>([])
  const [recent, remember] = useState<string[]>([])
  useEffect(() => {
    if (!ids.length)
      void request<string[]>({ op: 'recent' }, username)
        .then(remember)
        .catch((e) => fail(e.message))
  }, [username, ids])
  const [error, fail] = useState('')
  const [busy, pending] = useState(false)
  useEffect(() => {
    void request<Device[]>({ op: 'devices' }, username)
      .then((data) => {
        set(data)
        const online = data.filter((d) => d.state === 'online')
        if (online.length === 1) choose([online[0].id])
      })
      .catch((e) => fail(e.message))
  }, [username])
  async function prepare() {
    pending(true)
    fail('')
    try {
      const actions = selected.map((host) =>
        op === 'command' ? { op, host, cwd: path, command } : op === 'system' ? { op, host } : { op, host, path },
      )
      show((await request<Job[]>({ op: 'prepare', execute: true, actions }, username)).map((c) => c.id))
    } catch (e) {
      fail((e as Error).message)
    } finally {
      pending(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(o) => {
        if (!o) close()
      }}
    >
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>我的电脑</DialogTitle>
          <DialogDescription>选择电脑后回到对话，直接告诉助理要做什么。</DialogDescription>
        </DialogHeader>
        <ErrorText message={error} />
        {!devices ? (
          !error && <Skeleton className="h-20" />
        ) : devices.length === 0 ? (
          <p>请先到「助手管理 → 我的电脑」添加电脑。</p>
        ) : ids.length ? (
          <ComputerCards ids={ids} username={username} readOnly={readOnly} />
        ) : (
          <FieldGroup>
            {!!recent.length && (
              <Button type="button" variant="outline" onClick={() => show(recent)}>
                最近命令
              </Button>
            )}
            {devices.map((d) => (
              <Field orientation="horizontal" key={d.id}>
                <Checkbox
                  id={'host-' + d.id}
                  checked={selected.includes(d.id)}
                  disabled={d.state !== 'online'}
                  onCheckedChange={(v) => choose(v ? [...selected, d.id] : selected.filter((k) => k !== d.id))}
                />
                <FieldLabel className="wrap-anywhere" htmlFor={'host-' + d.id}>
                  {d.name} · {d.os}
                  {devices.some((x) => x.name === d.name && x.id !== d.id) && ' · ' + d.id}
                </FieldLabel>
                <Badge variant="outline">{deviceState[d.state]}</Badge>
              </Field>
            ))}
            {manual && <>
              <Field>
                <FieldLabel htmlFor="pc-operation">操作</FieldLabel>
                <Select value={op} onValueChange={(v) => select(v as Operation['op'])}>
                  <SelectTrigger id="pc-operation">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {Object.entries(label)
                      .filter(([k]) => !readOnly || !['command', 'upload'].includes(k))
                      .map(([k, v]) => (
                        <SelectItem key={k} value={k}>
                          {v}
                        </SelectItem>
                      ))}
                  </SelectContent>
                </Select>
              </Field>
              {op !== 'system' && (
                <Field>
                  <FieldLabel htmlFor="pc-path">
                    {op === 'command' ? '工作目录' : op === 'upload' ? '接收目录' : '路径'}
                  </FieldLabel>
                  <Input id="pc-path" value={path} onChange={(e) => edit(e.target.value)} />
                  <FieldDescription>使用完整路径，~ 表示用户主目录。</FieldDescription>
                </Field>
              )}
              {op === 'command' && (
                <Field>
                  <FieldLabel htmlFor="pc-command">执行内容</FieldLabel>
                  <Input id="pc-command" value={command} onChange={(e) => write(e.target.value)} maxLength={4096} />
                  <FieldDescription>Windows 使用 PowerShell，macOS 使用 sh。限时两分钟。</FieldDescription>
                </Field>
              )}
            </>}
          </FieldGroup>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={close}>
            关闭
          </Button>
          {ids.length ? (
            <Button type="button" variant="outline" onClick={() => show([])}>
              返回选择
            </Button>
          ) : !manual ? (
            <>
              <Button type="button" variant="outline" disabled={!devices?.length} onClick={() => setManual(true)}>手动操作</Button>
              <Button type="button" disabled={!selected.length} onClick={() => {
                const names = devices?.filter(d => selected.includes(d.id)).map(d => {
                  const unique = devices.filter(other => other.name === d.name).length === 1
                  return '「' + (unique && !/[「」]/u.test(d.name) ? d.name : d.id) + '」'
                })
                if (!names?.length) return
                chooseTargets('在' + names.join('和') + '电脑上，')
                close()
              }}>回到对话</Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setManual(false)}>返回</Button>
              <Button
                type="button"
                disabled={busy || !selected.length || (op === 'command' && !command.trim()) || (op !== 'system' && !path)}
                onClick={prepare}
              >
                {busy && <Spinner data-icon="inline-start" />}{op === 'command' ? '执行命令' : '下一步'}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
