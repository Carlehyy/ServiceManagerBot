import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { downloadBlob } from '@/components/ai-content/actions'
import { ExportError } from './exportError'
import type { Sheet } from './workbook'

export function useDownload() {
  const [busy, setBusy] = useState(false)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => { live.current = false }
  }, [])
  async function save(name: string, create: () => Promise<Blob>) {
    if (busy) return
    setBusy(true)
    const note = toast.loading('正在导出…')
    try {
      const blob = await create()
      if (live.current) downloadBlob(blob, name)
    } catch (error) {
      if (live.current) toast.error(error instanceof ExportError ? error.message : '导出失败，请重试')
    } finally {
      toast.dismiss(note)
      if (live.current) setBusy(false)
    }
  }
  return {
    busy, save,
    excel: (name: string, sheet: Sheet) => save(name + '.xlsx', async () =>
      (await import('./workbook')).workbook([sheet])),
    png: (name: string, src: string) => save(name + '.png', async () =>
      (await (await import('./images')).raster(src)).blob),
  }
}
