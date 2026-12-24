import { lazy, Suspense, useRef, useState } from 'react'
import { Map } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Spinner } from '@/components/spinner'

const MapDialog = lazy(() => import('@/pages/admin/map/MapDialog').catch(() => ({
  default: function Unavailable({ open, target, onClose }: { open: boolean; target: string; onClose: () => void }) {
    return <Dialog open={open || !!target} onOpenChange={next => { if (!next) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>作战地图加载失败</DialogTitle>
          <DialogDescription>请保存当前页面的内容后刷新重试。</DialogDescription>
        </DialogHeader>
        <Button type="button" variant="outline" onClick={() => window.location.reload()}>刷新重试</Button>
      </DialogContent>
    </Dialog>
  },
})))

/** 只有看板使用原地图锚点。其他页面的页签、会话与草稿始终留在原处。 */
export function MapLauncher({ section, setSection }: { section?: string; setSection: (id: string) => void }) {
  const trigger = useRef<HTMLButtonElement>(null)
  // 首次打开才加载。关闭后保留 Dialog 根节点，让焦点恢复和退出动画正常完成。
  const [open, setOpen] = useState<boolean | null>(null)
  const [localTarget, setLocalTarget] = useState('')
  const changeTarget = (id: string) => {
    if (section === undefined) {
      setLocalTarget(id)
      return
    }
    const { pathname, search } = window.location
    window.history.replaceState(window.history.state, '', pathname + search + (id ? '#' + id : ''))
    setSection(id)
  }
  return <>
    <Button ref={trigger} type="button" variant="ghost" size="sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Map data-icon="inline-start" />作战地图
    </Button>
    {(open !== null || section) && <Suspense fallback={<Spinner />}>
      <MapDialog open={!!open} target={section ?? localTarget} trigger={trigger}
        onTarget={id => { setOpen(true); changeTarget(id) }}
        onClose={() => { setOpen(false); changeTarget('') }} />
    </Suspense>}
  </>
}
