import { useEffect, useState, type RefObject } from 'react'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogTitle } from '@/components/ui/dialog'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { parseMapAnchor } from './anchors'
import { publishedRows } from './configured'
import type { MapRow } from './tiles'
import MapPage from './MapPage'

export default function MapDialog({ open, target, trigger, onTarget, onClose, preview }: {
  open: boolean
  target: string
  trigger?: RefObject<HTMLButtonElement | null>
  onTarget: (id: string) => void
  onClose: () => void
  preview?: readonly MapRow[]
}) {
  const [rows, setRows] = useState<readonly MapRow[]>()
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  const requested = open || (!!target && target !== 'admin-main')
  useEffect(() => {
    setRows(undefined)
    setFailed(false)
    if (!requested || preview) return
    let ignore = false
    publishedRows().then(data => { if (!ignore) setRows(data) }, () => { if (!ignore) setFailed(true) })
    return () => { ignore = true }
  }, [requested, preview, attempt])

  const data = preview ?? rows
  const anchor = data ? parseMapAnchor(target, data) : null
  return <Dialog open={open || !!anchor || (requested && failed)} onOpenChange={next => { if (!next) onClose() }}>
    <DialogContent className="flex flex-col overflow-hidden sm:max-w-[min(1216px,calc(100%-2rem))]"
      returnFocusTo={() => trigger?.current ?? null}>
      {data ? <MapPage rows={data} anchor={anchor} onTarget={onTarget} /> : <>
        <DialogTitle>作战地图</DialogTitle>
        {failed ? <Alert variant="destructive"><AlertTitle>地图加载失败</AlertTitle>
          <AlertDescription><Button type="button" variant="outline" size="sm" onClick={() => retry(n => n + 1)}>重试</Button></AlertDescription>
        </Alert> : <Skeleton className="h-48" />}
      </>}
    </DialogContent>
  </Dialog>
}
