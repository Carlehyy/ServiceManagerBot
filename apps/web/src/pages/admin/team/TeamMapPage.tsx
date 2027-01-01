import { useMemo, useRef, useState, type ReactNode } from 'react'
import { Download, Eye, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { AlertDialogContent } from '@/components/dialog-content'
import { Spinner } from '@/components/spinner'
import type { TeamMap } from '../../../../../smbot/src/admin/team-contract'
import { MapIdPrefix } from '../map/components/bits'
import MapDialog from '../map/MapDialog'
import MapPage, { parseMapAnchor } from '../map/MapPage'
import { configuredRows, defaultMap, mapWithCurrentCopy } from '../map/configured'
import type { MapRow } from '../map/tiles'
import { downloadCsv, mapEntryChanges, readMapFile } from './mapCsv'
import TeamPage, { type TeamFormProps } from './TeamPage'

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

export default function TeamMapPage() {
  return <TeamPage wide title="作战地图" form={MapForm} />
}

export function MapForm({ saved, save, busy: saving, conflict, setError }: TeamFormProps) {
  const [builtin] = useState(defaultMap)
  const current = saved.map ?? builtin
  const rows = useMemo(() => configuredRows(saved.map), [saved.map])
  const [currentTarget, selectCurrent] = useState('')
  const [pending, setPending] = useState<{ filename: string; map: TeamMap | null }>()
  const [confirmPublish, setConfirmPublish] = useState(false)
  const [preview, setPreview] = useState<readonly MapRow[]>()
  const [previewTarget, selectPreview] = useState('')
  const [reading, setReading] = useState(false)
  const busy = saving || reading
  const input = useRef<HTMLInputElement>(null)
  const candidate = pending && (pending.map ?? builtin)
  const impact = candidate && confirmPublish ? mapEntryChanges(current, candidate) : undefined

  function showMap(map: TeamMap | null) {
    selectPreview('')
    setPreview(configuredRows(map))
  }

  async function publish(map: TeamMap | null) {
    if (await save({ map })) {
      setPending(undefined)
      selectCurrent('')
      toast.success('作战地图已发布')
    }
  }

  async function upload(file: File) {
    // 重新选择的文件校验失败时，不能误发布之前的文件。
    setPending(undefined)
    setError('')
    setReading(true)
    try {
      const map = await readMapFile(file)
      setPending({ filename: file.name, map: JSON.stringify(map) === JSON.stringify(builtin) ? null : map })
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法读取文件，请重试')
    } finally { setReading(false) }
  }

  function renderHeader(search: ReactNode) {
    return <>
      <Frame variant="inverse" spacing="sm">
        <FrameHeader className="min-w-0 flex-row flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => downloadCsv(sample, '作战地图模板')}>
              <Download data-icon="inline-start" />下载模板
            </Button>
            <Button type="button" size="sm" variant={pending ? 'outline' : 'default'} disabled={busy || conflict}
              title="CSV UTF-8，每行一个条目，文件不超过 3 MB" onClick={() => input.current?.click()}>
              <Upload data-icon="inline-start" />{pending ? '重新上传' : '上传文件'}
            </Button>
            <Input ref={input} type="file" className="hidden" aria-label="上传 CSV" accept=".csv,text/csv" disabled={busy || conflict}
              onChange={e => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void upload(file)
              }} />
            <Button type="button" size="sm" variant="outline" onClick={() => downloadCsv(mapWithCurrentCopy(current), '作战地图')}>
              <Download data-icon="inline-start" />导出当前地图
            </Button>
            {saved.map && <Button type="button" size="sm" variant="ghost" onClick={() => downloadCsv(builtin, '内置作战地图')}>
              下载内置地图
            </Button>}
          </div>
          {search}
        </FrameHeader>
      </Frame>
      {pending && <Frame spacing="sm">
        <FramePanel className="flex min-w-0 flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1" role="status">
            <FrameTitle className="[overflow-wrap:anywhere]">待发布文件　{pending.filename}</FrameTitle>
            <FrameDescription>{mapSummary(pending.map ?? builtin)}。发布后将替换下方地图。</FrameDescription>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setPending(undefined); setError('') }}>移除文件</Button>
            <Button type="button" size="sm" variant="outline" onClick={() => showMap(pending.map)}><Eye data-icon="inline-start" />预览</Button>
            <Button type="button" size="sm" disabled={conflict || busy} onClick={() => setConfirmPublish(true)}>
              {saving && <Spinner data-icon="inline-start" />}发布
            </Button>
          </div>
        </FramePanel>
      </Frame>}
    </>
  }

  return <>
    <MapIdPrefix value="current:">
      <MapPage rows={rows} anchor={parseMapAnchor(currentTarget, rows)} onTarget={selectCurrent} renderHeader={renderHeader} />
    </MapIdPrefix>
    {preview && <MapDialog open onClose={() => setPreview(undefined)}>
      <MapPage rows={preview} anchor={parseMapAnchor(previewTarget, preview)} onTarget={selectPreview} />
    </MapDialog>}
    {pending && candidate && <AlertDialog open={confirmPublish} onOpenChange={setConfirmPublish}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>发布作战地图？</AlertDialogTitle>
          <AlertDialogDescription>发布后，团队成员将使用这份地图，整张当前地图会被替换。</AlertDialogDescription>
        </AlertDialogHeader>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
          <dt className="text-muted-foreground">当前地图</dt><dd>{mapSummary(current)}</dd>
          <dt className="text-muted-foreground">待发布</dt><dd>{mapSummary(candidate)}</dd>
          {impact && <><dt className="text-muted-foreground">条目变化</dt>
            <dd>新增 {impact.added} 个，移除 {impact.removed} 个</dd></>}
        </dl>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost">取消</AlertDialogCancel>
          <AlertDialogAction disabled={conflict || busy} onClick={() => { void publish(pending.map) }}>
            确认发布
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>}
  </>
}
