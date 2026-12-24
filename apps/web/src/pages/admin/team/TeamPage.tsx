import { useEffect, useState, type ComponentType } from 'react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { AlertDialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { api, ApiError } from '@/lib/api'
import { cn } from '@/lib/utils'
import type { TeamSettings } from '../../../../../smbot/src/admin/team-contract'

const endpoint = '/api/admin/team'
type Change = Pick<TeamSettings, 'name'> | Pick<TeamSettings, 'map'>

export interface TeamFormProps {
  saved: TeamSettings
  save: (change: Change) => Promise<TeamSettings | undefined>
  busy: boolean
  conflict: boolean
  setError: (message: string) => void
}

/** 两个独立页面共享加载和并发保存逻辑，各自的表单和未发布文件只在当前页面保留。 */
export default function TeamPage({ title, form: Form, wide }: { title: string; form: ComponentType<TeamFormProps>; wide?: boolean }) {
  const [saved, setSaved] = useState<TeamSettings>()
  const [failed, setFailed] = useState(false)
  const [attempt, retry] = useState(0)
  const [confirmReload, setConfirmReload] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)

  useEffect(() => {
    const request = new AbortController()
    api<TeamSettings>('GET', endpoint, undefined, { signal: request.signal }).then(
      data => { if (!request.signal.aborted) setSaved(data) },
      () => { if (!request.signal.aborted) setFailed(true) },
    )
    return () => request.abort()
  }, [attempt])

  function reload() {
    setSaved(undefined)
    setFailed(false)
    setConflict(false)
    setError('')
    retry(n => n + 1)
  }

  async function save(change: Change) {
    if (!saved || busy || conflict) return
    setBusy(true)
    setError('')
    try {
      const next = await api<TeamSettings>('PATCH', endpoint, { revision: saved.revision, ...change })
      setSaved(next)
      return next
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true)
      else setError('保存失败，请检查配置后重试')
    } finally { setBusy(false) }
  }

  return <div className={cn('mx-auto flex w-full min-w-0 flex-col gap-4', wide ? 'max-w-[1180px]' : 'max-w-3xl')}>
    <h1 className="sr-only">{title}</h1>
    {failed ? <Alert variant="destructive"><AlertTitle>无法加载团队配置</AlertTitle>
      <AlertDescription><Button type="button" variant="outline" size="sm" onClick={reload}>重试</Button></AlertDescription>
    </Alert> : !saved && <Skeleton role="status" aria-label="正在加载团队配置" className="h-52" />}
    {conflict && <Alert variant="warning"><AlertTitle>团队配置已被其他人更新</AlertTitle>
      <AlertDescription>请重新加载最新配置后再修改。
        <Button type="button" size="sm" variant="outline" onClick={() => setConfirmReload(true)}>重新加载</Button>
      </AlertDescription>
    </Alert>}
    {error && <Alert variant="destructive"><AlertTitle>操作未完成</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
    {saved && <Form saved={saved} save={save} busy={busy} conflict={conflict} setError={setError} />}
    <AlertDialog open={confirmReload} onOpenChange={setConfirmReload}>
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>重新加载？</AlertDialogTitle>
          <AlertDialogDescription>当前页面未保存的修改将被清除。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel variant="ghost">取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={reload}>确认</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>
}
