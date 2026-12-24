import { useEffect, useRef, useState } from 'react'
import { Download, Eye, LogIn, Map, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Frame, FrameDescription, FrameFooter, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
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
import { DEFAULT_TEAM_NAME, teamNameSchema, type TeamMap, type TeamSettings } from '../../../../../smbot/src/admin/team-contract'
import MapDialog from '../map/MapDialog'
import MapPage, { parseMapAnchor } from '../map/MapPage'
import { configuredRows, defaultMap } from '../map/configured'
import type { MapRow } from '../map/tiles'
import { downloadCsv, readMapFile } from './mapCsv'

const tabs = ['login', 'map'] as const
const endpoint = '/api/admin/team'
const sample: TeamMap = [{
  id: '', label: '团队指南', modules: [{ id: '', label: '新人入门', note: '', tiles: [
    { id: '', label: '入职培训', description: '了解团队的工作方式，阅读入职手册。', links: [{ label: '入职手册', url: '/knowledge' }], keepDetails: false },
  ] }],
}]

function mapSummary(map: TeamMap) {
  const modules = map.flatMap(row => row.modules)
  const count = modules.reduce((total, group) => total + group.tiles.length, 0)
  return `${map.length} 个分区 · ${modules.length} 个模块 · ${count} 个条目`
}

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
  const [builtin] = useState(defaultMap)
  const current = saved.map ?? builtin
  const [pending, setPending] = useState<{ filename: string; map: TeamMap | null }>()
  const [preview, setPreview] = useState<readonly MapRow[]>()
  const [target, setTarget] = useState('')
  const [confirmReload, setConfirmReload] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const validName = teamNameSchema.safeParse(name)

  function showMap(map: TeamMap | null) {
    setTarget('')
    setPreview(configuredRows(map))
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
        setPending(undefined)
        toast.success('作战地图已发布')
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true)
      else setError('保存失败，请检查配置后重试')
    } finally { setBusy(false) }
  }

  async function upload(file: File) {
    // 重新选择的文件校验失败时，不能误发布之前的文件。
    setPending(undefined)
    setError('')
    setBusy(true)
    try {
      const map = await readMapFile(file)
      setPending({ filename: file.name, map: JSON.stringify(map) === JSON.stringify(builtin) ? null : map })
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法读取文件，请重试')
    } finally { setBusy(false) }
  }

  return <WorkspaceTabs className="min-w-0 gap-4" value={tab} onValueChange={v => { selectTab(v as typeof tab); setError('') }}>
    <h1 className="sr-only">团队配置</h1>
    <TabsList aria-label="团队配置">
      <TabsTrigger value="login"><LogIn />登录页面</TabsTrigger>
      <TabsTrigger value="map"><Map />作战地图</TabsTrigger>
    </TabsList>
    {conflict && <Alert variant="warning"><AlertTitle>团队配置已被其他人更新</AlertTitle>
      <AlertDescription>请重新加载最新配置后再修改。
        <Button type="button" size="sm" variant="outline" onClick={() => setConfirmReload(true)}>重新加载</Button>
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
      <Frame className="max-w-3xl">
        <FrameHeader><FrameTitle>作战地图</FrameTitle></FrameHeader>
        <FramePanel className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-1">
            <FrameTitle>当前地图</FrameTitle>
            <FrameDescription>{mapSummary(current)}</FrameDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => showMap(saved.map)}>
              <Eye data-icon="inline-start" />查看地图
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => downloadCsv(current, '作战地图')}>
              <Download data-icon="inline-start" />导出当前地图
            </Button>
          </div>
        </FramePanel>
        <FramePanel className="flex min-w-0 flex-col gap-3">
          <div className="flex flex-col gap-1">
            <FrameTitle>更新地图</FrameTitle>
            <FrameDescription>在本地填写模板或修改导出的地图，每行一个条目。请另存为 CSV UTF-8，文件不超过 3 MB。</FrameDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => downloadCsv(sample, '作战地图模板')}>
              <Download data-icon="inline-start" />下载模板
            </Button>
            <Button type="button" size="sm" variant={pending ? 'outline' : 'default'} disabled={busy || conflict}
              onClick={() => input.current?.click()}>
              <Upload data-icon="inline-start" />{pending ? '重新上传' : '上传文件'}
            </Button>
            <Input ref={input} type="file" className="hidden" aria-label="上传 CSV" accept=".csv,text/csv" disabled={busy || conflict}
              onChange={e => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void upload(file)
              }} />
            {saved.map && <Button type="button" size="sm" variant="ghost" onClick={() => downloadCsv(builtin, '内置作战地图')}>
              下载内置地图
            </Button>}
          </div>
          {pending && <div className="flex min-w-0 flex-col gap-1" role="status">
            <FrameTitle className="[overflow-wrap:anywhere]">待发布文件　{pending.filename}</FrameTitle>
            <FrameDescription>{mapSummary(pending.map ?? builtin)}。发布后将替换全部成员的当前地图。</FrameDescription>
          </div>}
        </FramePanel>
        {pending && <FrameFooter className="flex flex-row flex-wrap justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setPending(undefined); setError('') }}>移除文件</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => showMap(pending.map)}><Eye data-icon="inline-start" />预览</Button>
          <Button type="button" size="sm" disabled={conflict || busy} onClick={() => void save({ map: pending.map })}>
            {busy && <Spinner data-icon="inline-start" />}发布
          </Button>
        </FrameFooter>}
      </Frame>
    </TabsContent>
    {preview && <MapDialog open onClose={() => setPreview(undefined)}>
      <MapPage rows={preview} anchor={parseMapAnchor(target, preview)} onTarget={setTarget} />
    </MapDialog>}
    <AlertDialog open={confirmReload} onOpenChange={setConfirmReload}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>重新加载？</AlertDialogTitle>
          <AlertDialogDescription>未保存的团队名称和待发布文件将被清除。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost">取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={reload}>确认</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </WorkspaceTabs>
}
