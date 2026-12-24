import { useState, useEffect, useRef } from 'react'
import { requestId } from '@/lib/request-id'
import { api, ApiError } from '@/lib/api'
import { DialogContent, AlertDialogContent } from '@/components/dialog-content'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogFooter,
  AlertDialogDescription,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Input } from '@/components/ui/input'
import { FieldError } from '@/components/ui/field'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/spinner'
import { PluginCall, Receipt, statuses, sources, type Call } from '@/components/plugin-call'
import { initialFields, PluginFields, validFields } from './PluginFields'
import type { Values, HttpManifest } from '../../../../../smbot/src/integrations/plugins/http-contract'
import type { List } from './PluginList'

const root = '/api/admin/integrations/plugins'
type Result = {
  confirmationId?: string
  expires?: number
  result?: string
  preview?: string
  callId?: string
  ms?: number
}
type Page = { rows: Call[]; callRevision: number; next?: string; page: string }
type Props = { list: List; close: () => void }
function Menu({
  label,
  value,
  change,
  options,
}: {
  label: string
  value: string
  change: (v: string) => void
  options: Record<string, string>
}) {
  return (
    <Select value={value || '_'} onValueChange={(s) => change(s === '_' ? '' : s)}>
      <SelectTrigger size="sm" aria-label={label} className="max-w-full">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="_">{label}</SelectItem>
        {Object.entries(options).map(([k, v]) => (
          <SelectItem key={k} value={k}>
            {v}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
function DialogBody({
  title,
  subtitle,
  close,
  children,
}: {
  title: string
  subtitle: string
  close: () => void
  children: React.ReactNode
}) {
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{subtitle}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  )
}
export function Debug({
  list,
  close,
  id,
  http,
  enabled,
}: { id: string; http: HttpManifest; enabled: boolean } & Props) {
  const [tool, setTool] = useState(http.tools[0]!)
  const [args, update] = useState<Values>(() => initialFields(tool.inputs))
  const [session] = useState(() => requestId())
  const [output, setOutput] = useState<Result>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const path = root + '/' + id + '/debug/'
  const revision = list.revision,
    page = list.page
  const epoch = useRef(0)
  const pending = useRef<string | undefined>(undefined)
  function send(action: string, data: object) {
    return api<Result>('POST', path + action, { revision, page, data: { session, ...data } })
  }
  function invalidate() {
    epoch.current++
    const confirmationId = pending.current
    pending.current = undefined
    if (confirmationId) void send('decision', { confirmationId, accept: false }).catch(() => {})
  }
  useEffect(() => invalidate, [])
  useEffect(() => {
    if (!output) return
    // Server deadlines and relative time filters use wall-clock time.
    const timer = setTimeout(
      () => {
        invalidate()
        setOutput(undefined)
        update({})
        setError('调试内容已过期，请重新输入')
      },
      output.expires ? Math.max(0, output.expires - new Date().getTime()) : 600000,
    )
    return () => clearTimeout(timer)
  }, [output])
  function change(v: Values) {
    invalidate()
    update(v)
    setOutput(undefined)
    setError('')
  }
  async function run(action: string, accept = false) {
    const confirmationId = pending.current
    pending.current = undefined
    const n = ++epoch.current
    setBusy(true)
    setError('')
    setOutput(undefined)
    try {
      const data = await send(action, action === 'decision' ? { confirmationId, accept } : { tool: tool.name, args })
      if (n !== epoch.current) {
        if (data.confirmationId)
          void send('decision', { confirmationId: data.confirmationId, accept: false }).catch(() => {})
        return
      }
      pending.current = data.confirmationId
      setOutput(data)
    } catch (e) {
      if (n === epoch.current)
        setError(
          e instanceof ApiError ? e.message : accept ? '结果待核实，请到业务系统核对。' : '调试失败，请重新打开。',
        )
    } finally {
      if (n === epoch.current) setBusy(false)
    }
  }
  const disabled = busy || !validFields(tool.inputs, args)
  return (
    <DialogBody
      title="调试插件"
      subtitle={http.name + (enabled ? ' · 仅使用本人授权' : ' · 已停用，仅本地预览')}
      close={close}
    >
      <div className="grid min-w-0 gap-5 md:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-3">
          <Select
            value={tool.name}
            disabled={busy}
            onValueChange={(v) => {
              const t = http.tools.find((t) => t.name === v)!
              setTool(t)
              change(initialFields(t.inputs))
            }}
          >
            <SelectTrigger size="sm" aria-label="选择工具">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {http.tools.map((t) => (
                <SelectItem value={t.name} key={t.name}>
                  {t.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-sm wrap-anywhere">{tool.description}</p>
          <PluginFields fields={tool.inputs} values={args} change={change} busy={busy} />
          <div className="flex flex-wrap gap-2">
            {!output?.confirmationId && (
              <Button
                size="sm"
                disabled={disabled}
                variant={enabled && tool.effect === 'read' ? 'outline' : 'default'}
                onClick={() => void run('preview')}
              >
                {enabled && tool.effect === 'write' ? '预览写入' : '本地预览'}
              </Button>
            )}
            {enabled && tool.effect === 'read' && (
              <Button size="sm" disabled={disabled} onClick={() => void run('query')}>
                执行查询
              </Button>
            )}
          </div>
        </div>
        <div aria-live="polite" className="flex min-w-0 flex-col gap-3 text-sm wrap-anywhere">
          {busy ? (
            <Spinner />
          ) : error ? (
            <FieldError>{error}</FieldError>
          ) : output ? (
            <>
              {output.confirmationId && (
                <strong>
                  确认后将真实写入 {http.target} · 有效至 {new Date(output.expires!).toLocaleTimeString()}
                </strong>
              )}
              <p className="whitespace-pre-wrap">{output.result ?? output.preview}</p>
              {output.result && <Receipt text={output.result} />}
              {output.callId && (
                <p className="text-muted-foreground">
                  调用号 {output.callId}
                  {output.ms !== undefined && ' · ' + output.ms + ' ms'}
                </p>
              )}
              {output.result && !output.callId && <p>记录暂不可用</p>}
              {output.confirmationId && (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" onClick={() => void run('decision', true)}>
                    确认执行
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void run('decision')}>
                    取消变更
                  </Button>
                </div>
              )}
            </>
          ) : (
            <p className="text-muted-foreground">预览或执行后的结果显示在这里。关闭后清除。</p>
          )}
        </div>
      </div>
    </DialogBody>
  )
}
export function Activity({ list, close, id, back }: { id?: string; back: (row: Call) => void } & Props) {
  const [filter, setFilter] = useState<Record<string, string>>({ installation: id ?? '' })
  const [data, setData] = useState<Page>()
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [reload, refresh] = useState(0)
  // Keep the filter anchor stable while following the signed cursor.
  const [periods] = useState(() => ({
    [new Date().getTime() - 3600000]: '近 1 小时',
    [new Date().getTime() - 86400000]: '近 24 小时',
  }))
  const items = Object.fromEntries(list.items.map((i) => [i.id, i.manifest.name]))
  const installation = filter.installation
  useEffect(() => {
    const ctrl = new AbortController()
    const params = new URLSearchParams(Object.entries(filter).filter(([, v]) => v))
    setData(undefined)
    setError('')
    const timer = setTimeout(
      () =>
        void api<Page>('GET', root + '/calls?' + params, undefined, { signal: ctrl.signal })
          .then((d) => {
            if (d.page !== list.page) throw new ApiError('账号已变化，请刷新', 403)
            if (!ctrl.signal.aborted) setData(d)
          })
          .catch((e) => {
            if (!ctrl.signal.aborted) setError(e instanceof ApiError ? e.message : '记录暂不可用')
          }),
      180,
    )
    return () => {
      clearTimeout(timer)
      ctrl.abort()
    }
  }, [filter, reload])
  const change = (k: string) => (v: string) => setFilter({ ...filter, cursor: '', [k]: v })
  async function clear() {
    if (!data) return
    setBusy(true)
    try {
      await api('DELETE', root + '/calls', {
        page: list.page,
        revision: list.revision,
        data: { installation: installation || undefined, callRevision: data.callRevision },
      })
      change('cursor')('')
    } catch {
      setError('记录已变化，请刷新后重试')
    } finally {
      setBusy(false)
    }
  }
  return (
    <DialogBody title="调用记录" subtitle="仅本人可见，最多保留最近 7 天的 300 条已结束记录。" close={close}>
      <div className="flex min-w-0 flex-wrap gap-2">
        <Menu label="全部插件" value={installation ?? ''} change={change('installation')} options={items} />
        <Menu label="全部来源" value={filter.source ?? ''} change={change('source')} options={sources} />
        <Menu label="全部状态" value={filter.status ?? ''} change={change('status')} options={statuses} />
        <Menu label="最近 7 天" value={filter.since ?? ''} change={change('since')} options={periods} />
        <Input
          className="min-w-0 flex-1"
          aria-label="工具名称"
          placeholder="工具名称"
          value={filter.tool ?? ''}
          onChange={(e) => change('tool')(e.target.value)}
        />
        <Input
          aria-label="调用号"
          placeholder="按完整调用号查找"
          value={filter.callId ?? ''}
          onChange={(e) => change('callId')(e.target.value)}
        />
      </div>
      {error ? (
        <FieldError>{error}</FieldError>
      ) : !data ? (
        <Spinner />
      ) : !data.rows.length ? (
        <p className="text-sm text-muted-foreground">没有匹配记录，可在管理插件中调试。</p>
      ) : (
        data.rows.map((row) => (
          <div key={row.id} className="flex min-w-0 flex-col gap-2">
            <Separator />
            <PluginCall detail row={{ ...row, name: items[row.installation] }} />
            {row.room && (
              <Button variant="outline" className="self-start" size="sm" onClick={() => back(row)}>
                返回对话
              </Button>
            )}
          </div>
        ))
      )}
      <DialogFooter>
        <Button size="sm" variant="ghost" disabled={busy || !data} onClick={() => setConfirm(true)}>
          清空记录
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            change('cursor')('')
            refresh(reload + 1)
          }}
        >
          刷新
        </Button>
        {filter.cursor && (
          <Button size="sm" variant="outline" onClick={() => change('cursor')('')}>
            第一页
          </Button>
        )}
        {data?.next && (
          <Button size="sm" onClick={() => change('cursor')(data.next!)}>
            下一页
          </Button>
        )}
      </DialogFooter>
      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>清空已结束的记录？</AlertDialogTitle>
            <AlertDialogDescription>
              将清空「{items[installation ?? ''] ?? '全部插件'}」的所有已结束记录，其他筛选条件不生效。此操作无法撤销。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void clear()}>
              确认清空
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </DialogBody>
  )
}
