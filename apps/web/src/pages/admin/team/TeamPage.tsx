import { useEffect, useRef, useState } from 'react'
import { Download, Eye, LogIn, Map, RotateCcw, Trash2, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Frame, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Brand } from '@/components/layout'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { useHashTabs } from '@/hooks/use-hash-tabs'
import { api, ApiError } from '@/lib/api'
import { NAME_CHANGED } from '@/lib/team-name'
import { DEFAULT_TEAM_NAME, mapSchema, teamNameSchema, type TeamMap, type TeamSettings } from '../../../../../smbot/src/admin/team-contract'
import MapDialog from '../map/MapDialog'
import MapPage, { parseMapAnchor } from '../map/MapPage'
import { configuredRows, defaultMap } from '../map/configured'
import type { MapRow } from '../map/tiles'
import { MapEditor, type Confirm, type Position } from './MapEditor'
import { csvLimit, downloadCsv, importCsv, issueText } from './mapCsv'

const tabs = ['login', 'map'] as const
const endpoint = '/api/admin/team'
const sample: TeamMap = [{
  id: '', label: '团队指南', modules: [{ id: '', label: '新人入门', note: '', tiles: [
    { id: '', label: '入职培训', description: '了解团队的工作方式，阅读入职手册。', links: [{ label: '入职手册', url: '/knowledge' }], keepDetails: false },
  ] }],
}]

export default function TeamPage() {
  const [saved, setSaved] = useState<TeamSettings>()
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let ignore = false
    setFailed(false)
    setSaved(undefined)
    api<TeamSettings>('GET', endpoint).then(data => { if (!ignore) setSaved(data) }, () => { if (!ignore) setFailed(true) })
    return () => { ignore = true }
  }, [attempt])
  if (failed) return <Alert variant="destructive"><AlertTitle>无法加载团队配置</AlertTitle>
    <AlertDescription><Button type="button" variant="outline" size="sm" onClick={() => retry(n => n + 1)}>重试</Button></AlertDescription>
  </Alert>
  if (!saved) return <div role="status" aria-label="正在加载团队配置" className="flex flex-col gap-4">
    <Skeleton className="h-8 w-48" /><Skeleton className="h-52" />
  </div>
  return <Settings initial={saved} reload={() => retry(n => n + 1)} />
}

function Settings({ initial, reload }: { initial: TeamSettings; reload: () => void }) {
  const [tab, selectTab] = useHashTabs(tabs, 'login')
  const [saved, setSaved] = useState(initial)
  const [name, setName] = useState(saved.name)
  const [map, setMap] = useState<TeamMap>(() => saved.map ?? defaultMap())
  const [position, select] = useState<Position>([0, 0, 0])
  const [preview, setPreview] = useState<readonly MapRow[]>()
  const [target, setTarget] = useState('')
  const [dialog, setDialog] = useState<{ title: string; description: string; run: () => void }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const validName = teamNameSchema.safeParse(name)
  const confirm: Confirm = (title, description, run) => setDialog({ title, description, run })
  const replaceMap = (next: TeamMap) => {
    setMap(next)
    select([0, 0, 0])
    setError('')
  }

  async function save(change: { name: string } | { map: TeamMap | null }) {
    setBusy(true)
    setError('')
    try {
      const next = await api<TeamSettings>('PATCH', endpoint, { revision: saved.revision, ...change })
      setSaved(next)
      if ('name' in change) {
        setName(next.name)
        window.dispatchEvent(new CustomEvent(NAME_CHANGED, { detail: next.name }))
        toast.success('团队名称已保存')
      } else {
        setMap(next.map ?? defaultMap())
        toast.success('作战地图已发布')
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true)
      else setError('保存失败，请检查配置后重试')
    } finally { setBusy(false) }
  }

  function validated() {
    const result = mapSchema.safeParse(map)
    if (result.success) {
      setError('')
      return result.data
    }
    const path = result.error.issues[0].path
    if (typeof path[0] === 'number') select([path[0], Number(path[2] ?? 0), Number(path[4] ?? 0)])
    setError(issueText(path))
    const index = path[6] ?? 0
    const field = path.includes('links') ? (path.at(-1) === 'label' ? 'label-' : 'url-') + String(index)
      : path.includes('description') ? 'tile-description' : path.includes('note') ? 'module-note'
        : path.includes('tiles') ? 'tile-name' : path.includes('modules') ? 'module-name' : 'row-name'
    requestAnimationFrame(() => document.getElementById(field)?.focus())
  }

  // 内置地图由 null 表示，预览和发布使用同一种判定，恢复默认后仍沿用内置版式和详情。
  const candidate = (next: TeamMap) => JSON.stringify(next) === JSON.stringify(defaultMap()) ? null : next

  async function upload(file: File) {
    if (file.size > csvLimit) return setError('CSV 文件不能超过 3 MB')
    setBusy(true)
    try {
      const data = await file.arrayBuffer()
      const next = importCsv(new TextDecoder('utf-8', { fatal: true }).decode(data))
      const count = next.flatMap(r => r.modules.flatMap(m => m.tiles)).length
      confirm('导入地图？', '共 ' + next.length + ' 个分区、' + count + ' 个条目。将替换当前草稿，发布后对成员生效。', () => replaceMap(next))
    } catch (e) {
      setError(e instanceof Error && !(e instanceof TypeError) ? e.message : '无法读取文件，请另存为 CSV UTF-8 后重试')
    } finally { setBusy(false) }
  }

  return <WorkspaceTabs className="min-w-0 gap-4" value={tab} onValueChange={v => { selectTab(v as typeof tab); setError('') }}>
    <h1 className="sr-only">团队配置</h1>
    <TabsList aria-label="团队配置">
      <TabsTrigger value="login"><LogIn />登录页面</TabsTrigger>
      <TabsTrigger value="map"><Map />作战地图</TabsTrigger>
    </TabsList>
    {conflict && <Alert variant="warning"><AlertTitle>团队配置已被其他人更新</AlertTitle>
      <AlertDescription>可先导出地图，再加载最新配置。
        <Button type="button" size="sm" variant="outline" onClick={() => confirm('重新加载？', '将丢弃两个标签页中未保存的修改。', reload)}>重新加载</Button>
      </AlertDescription>
    </Alert>}
    {error && <Alert variant="destructive"><AlertTitle>操作未完成</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
    <TabsContent value="login" className="min-w-0">
      <Frame className="max-w-3xl">
        <FrameHeader><FrameTitle>团队名称</FrameTitle></FrameHeader>
        <FramePanel className="grid min-w-0 items-center gap-6 md:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="team-name">显示名称<RequiredMark /></FieldLabel>
            <Input id="team-name" required maxLength={32} disabled={busy} value={name}
              onChange={e => setName(e.target.value)} aria-invalid={!validName.success} />
            {validName.success ? <FieldDescription>同步到登录页、首次改密、侧栏和浏览器标题</FieldDescription>
              : <FieldError>请输入 1 至 32 个字符的团队名称</FieldError>}
          </Field>
          <div className="flex min-w-0 flex-col gap-2" aria-live="polite">
            <span className="text-xs text-muted-foreground">登录页预览</span>
            <Brand compact iconSize={34} title={name.trim() || saved.name} />
          </div>
        </FramePanel>
        <FrameFooter className="flex flex-row flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" disabled={busy || name === DEFAULT_TEAM_NAME} onClick={() => setName(DEFAULT_TEAM_NAME)}>恢复默认</Button>
          <Button type="button" disabled={busy || conflict || !validName.success || name.trim() === saved.name}
            onClick={() => void save({ name: name.trim() })}>{busy && <Spinner data-icon="inline-start" />}保存</Button>
        </FrameFooter>
      </Frame>
    </TabsContent>
    <TabsContent value="map" className="min-w-0">
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => downloadCsv(sample, '作战地图模板')}>下载模板</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => input.current?.click()}><Upload data-icon="inline-start" />导入</Button>
            <Input ref={input} type="file" className="hidden" aria-label="导入 CSV" accept=".csv,text/csv" onChange={e => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void upload(file)
            }} />
            <Button type="button" size="sm" variant="outline" onClick={() => {
              const next = validated()
              if (next) downloadCsv(next, '作战地图')
            }}><Download data-icon="inline-start" />导出</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() =>
              confirm('恢复默认地图？', '将用内置地图替换当前草稿，发布后对成员生效。', () => replaceMap(defaultMap()))}>
              <RotateCcw data-icon="inline-start" />恢复默认</Button>
          </div>
          <div className="flex gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => {
              const next = validated()
              if (next) { setTarget(''); setPreview(configuredRows(candidate(next))) }
            }}><Eye data-icon="inline-start" />预览</Button>
            <Button type="button" size="sm" disabled={conflict || busy} onClick={() => {
              const next = validated()
              if (next) void save({ map: candidate(next) })
            }}>{busy && <Spinner data-icon="inline-start" />}发布</Button>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">支持 CSV UTF-8 文件。草稿仅保留在当前页面，发布后全员可见。</p>
        <MapEditor map={map} setMap={next => { setMap(next); setError('') }} position={position} select={select} confirm={confirm} />
      </fieldset>
    </TabsContent>
    {preview && <MapDialog open onClose={() => setPreview(undefined)}>
      <MapPage rows={preview} anchor={parseMapAnchor(target, preview)} onTarget={setTarget} />
    </MapDialog>}
    <AlertDialog open={!!dialog} onOpenChange={open => { if (!open) setDialog(undefined) }}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
          <AlertDialogTitle>{dialog?.title}</AlertDialogTitle>
          <AlertDialogDescription>{dialog?.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost">取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => dialog?.run()}>确认</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </WorkspaceTabs>
}
