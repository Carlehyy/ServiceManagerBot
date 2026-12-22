import { CircleCheck, CircleAlert, Download, Info, RotateCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Progress } from '@/components/ui/progress'
import { Spinner } from '@/components/spinner'
import { island, type IslandUpdate } from '@/lib/island'

export type UpdateView = 'about' | 'check'
const labels = {
  idle: '检查更新', checking: '正在检查更新', current: '已是最新版本',
  downloading: '正在下载更新', installing: '正在安装更新', ready: '更新已就绪', error: '更新失败',
}

export function IslandUpdateDialog({ state, view, busy, close, check }: {
  state?: IslandUpdate; view?: UpdateView; busy: boolean; close: () => void; check: () => void
}) {
  const phase = state?.phase ?? 'idle'
  if (view === 'about') return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="sm:max-w-sm">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2"><Info aria-hidden />关于 SMBot</DialogTitle>
        <DialogDescription>灵动岛桌面客户端{state && <> · v1.0.{state.current}</>}</DialogDescription>
      </DialogHeader>
      <p className="text-muted-foreground">拖动标题栏移动窗口，双击标题栏或胶囊切换收放。点击右上角的调色板切换外观。</p>
      <DialogFooter><Button type="button" onClick={close}>关闭</Button></DialogFooter>
    </DialogContent>
  </Dialog>
  const ready = phase === 'ready'
  const working = ['checking', 'downloading', 'installing'].includes(phase)
  const Icon = working ? Spinner : phase === 'error' ? CircleAlert : ready || phase === 'current' ? CircleCheck : Download
  return <Dialog open={!!view} onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="sm:max-w-sm">
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2" aria-live="polite">
          <Icon aria-hidden className={phase === 'error' ? 'text-destructive' : 'text-muted-foreground'} />
          {labels[phase]}
        </DialogTitle>
        <DialogDescription>
          {state ? <>当前版本 v1.0.{state.current}{state.latest && <> · 新版本 v1.0.{state.latest}</>}</> : 'SMBot 桌面客户端'}
        </DialogDescription>
      </DialogHeader>
      {!state ? <p>此客户端仅支持后台更新。请从托盘退出，再通过最新的 SMBot 快捷方式启动。</p> : <>
        {phase === 'downloading' && <div className="flex items-center gap-3">
          <Progress aria-label="下载进度" value={state.progress} /><span className="tabular-nums">{state.progress}%</span>
        </div>}
        {phase !== 'checking' && <div className="grid gap-1">
          <p className="font-medium">{state.latest ? '新版内容' : '本版内容'}</p>
          <p className="text-muted-foreground">{state.notes}</p>
        </div>}
        {phase === 'error' && <p role="alert" className="text-destructive">{state.message}</p>}
        {ready && <p role="status">{busy ? '助手正在思考，请等回复结束后再重启。' : '重启 SMBot 即可使用新版。也可以稍后从快捷方式重新打开。'}</p>}
        {working && <p className="text-muted-foreground">关闭此窗口后仍会在后台继续。</p>}
      </>}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={close}>{ready ? '稍后重启' : working ? '后台继续' : '关闭'}</Button>
        {ready ? <Button type="button" disabled={busy} onClick={() => island?.update?.('restart')}><RotateCw />立即重启</Button>
          : state && !working && <Button type="button" onClick={check}>{phase === 'error' ? '重试' : phase === 'current' ? '重新检查' : '检查更新'}</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
