import { useEffect, useState } from 'react'
import { RotateCcw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { changeAppTrash, listTrashedApps, sharedAppsErrorMessage, type SharedApp, type TrashedApp } from './sharedAppsApi'
import { formatSharedAppTime, sharedAppKindLabel } from './sharedAppsFlow'

export function DeleteAppDialog({ app, close, done, purge = false }: {
  purge?: boolean
  app: SharedApp | TrashedApp
  close: () => void
  done: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function confirm() {
    if (busy) return
    setError('')
    setBusy(true)
    try {
      await changeAppTrash(app, purge ? 'purge' : 'trash')
      toast.success(purge ? '应用已彻底删除' : '已移入回收站，30 天内可恢复')
      done()
    } catch (cause) {
      setError(sharedAppsErrorMessage(cause, '删除失败，请重试'))
    } finally { setBusy(false) }
  }
  return <AlertDialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <AlertDialogContent size="sm" returnFocusTo={() => document.getElementById(purge ? 'trash-heading' : 'open-app-trash')}>
      <AlertDialogHeader>
        <AlertDialogMedia className="bg-destructive/10 text-destructive"><Trash2 /></AlertDialogMedia>
        <AlertDialogTitle className="wrap-anywhere">{purge ? '彻底删除' : '删除应用'}「{app.name}」？</AlertDialogTitle>
        <AlertDialogDescription>
          {purge
            ? (app.kind === 'web' ? '应用、草稿和所有版本将永久删除，无法恢复。'
              : app.kind === 'form' ? '应用和你提交的记录将永久删除，无法恢复。' : '应用将永久删除，无法恢复。')
            : ('published' in app && app.published ? '将立即停止共享，原链接失效。' : '移入回收站后，应用将无法打开。')}
          {!purge && '30 天内可恢复为私人应用，到期自动清理。'}
          {app.kind === 'form' && '其他成员仍可查看自己的历史记录。'}
        </AlertDialogDescription>
      </AlertDialogHeader>
      {error && <Alert variant="destructive"><AlertTitle>操作未完成</AlertTitle><AlertDescription>{error}</AlertDescription></Alert>}
      <AlertDialogFooter>
        <AlertDialogCancel variant="ghost" disabled={busy}>取消</AlertDialogCancel>
        <AlertDialogAction variant="destructive" disabled={busy} onClick={event => { event.preventDefault(); void confirm() }}>
          {busy ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}
          {purge ? '彻底删除' : '移入回收站'}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
}

export function AppTrashDialog({ close, restored }: { close: () => void; restored: () => void }) {
  const [items, setItems] = useState<TrashedApp[] | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [target, setTarget] = useState<TrashedApp | null>(null)
  const [busy, setBusy] = useState('')
  useEffect(() => {
    let current = true
    setError('')
    setItems(null)
    void listTrashedApps().then(result => { if (current) setItems(result) })
      .catch(cause => { if (current) setError(sharedAppsErrorMessage(cause, '回收站加载失败，请重试')) })
    return () => { current = false }
  }, [attempt])

  async function restore(app: TrashedApp) {
    if (busy) return
    setBusy(app.id)
    try {
      await changeAppTrash(app, 'restore')
      toast.success('已恢复到「我的应用」，仅自己可见')
      restored()
    } catch (cause) {
      setError(sharedAppsErrorMessage(cause, '恢复失败，请重试'))
    } finally { setBusy('') }
  }
  return <Dialog open onOpenChange={open => { if (!open && !busy && !target) close() }}>
    <DialogContent showCloseButton={!busy} className="flex min-w-0 flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader>
        <DialogTitle><span id="trash-heading" tabIndex={-1}>回收站</span></DialogTitle>
        <DialogDescription>应用保留 30 天，恢复后仅自己可见。</DialogDescription>
      </DialogHeader>
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain">
        {error ? <Alert variant="destructive">
          <AlertTitle>操作未完成</AlertTitle><AlertDescription>{error}</AlertDescription>
          <AlertAction><Button type="button" variant="outline" size="sm" onClick={() => setAttempt(n => n + 1)}>重新加载</Button></AlertAction>
        </Alert> : !items ? <div role="status" aria-label="正在加载回收站" className="flex flex-col gap-3">
          {[1, 2, 3].map(key => <Skeleton key={key} className="h-12 w-full" />)}
        </div> : items.length === 0 ? <EmptyState icon={<Trash2 />} title="回收站为空" desc="删除的应用会出现在这里。" />
          : items.map(app => <section key={app.id} aria-label={app.name} className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-col gap-0.5">
              <h3 className="text-sm font-medium wrap-anywhere">{app.name}</h3>
              <p className="text-xs text-muted-foreground tabular-nums">{sharedAppKindLabel(app.kind)} · {formatSharedAppTime(app.expiresAt)} 清理</p>
            </div>
            <div className="flex items-center gap-1">
              <Button type="button" variant="outline" size="sm" disabled={!!busy} onClick={() => void restore(app)}>
                {busy === app.id ? <Spinner data-icon="inline-start" /> : <RotateCcw data-icon="inline-start" />}恢复
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={() => setTarget(app)}>彻底删除</Button>
            </div>
          </section>)}
      </div>
      {target && <DeleteAppDialog purge app={target} close={() => setTarget(null)} done={() => {
        setItems(current => current?.filter(item => item.id !== target.id) ?? null)
        setTarget(null)
      }} />}
    </DialogContent>
  </Dialog>
}
