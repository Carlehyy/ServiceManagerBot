import { useEffect, useRef, useState } from 'react'
import { Map } from 'lucide-react'
import { Button } from '@/components/ui/button'
import MapDialog from '@/pages/admin/map/MapDialog'
import { createMapLoader, type MapState } from '@/pages/admin/map/published'

interface LauncherProps {
  section?: string
  setSection: (id: string) => void
}

export function MapLauncher({ route, ...props }: LauncherProps & { route: string }) {
  const [state, setState] = useState<MapState>()
  const [loader] = useState(() => createMapLoader(setState))
  useEffect(() => {
    void loader.refresh()
    return loader.cancel
  }, [loader])

  // 换页只重置弹窗与定位，保留本次登录已经准备好的地图。
  return <Launcher key={route} {...props} state={state} refresh={loader.refresh} />
}

/** 只有看板使用原地图锚点。其他页面的页签、会话与草稿始终留在原处。 */
function Launcher({ section, setSection, state, refresh }: LauncherProps & { state: MapState; refresh: () => void }) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [localTarget, setLocalTarget] = useState('')
  const target = section ?? localTarget
  const requested = open || (!!target && target !== 'admin-main')
  useEffect(() => {
    if (requested) refresh()
  }, [requested, refresh])

  const changeTarget = (id: string) => {
    if (section === undefined) {
      setLocalTarget(id)
      return
    }
    const { pathname, search } = window.location
    window.history.replaceState(window.history.state, '', pathname + search + (id ? '#' + id : ''))
    setSection(id)
  }
  const view = state === 'failed' ? undefined : state
  const anchor = view?.parseMapAnchor(target, view.rows) ?? null
  return <>
    <Button ref={trigger} type="button" variant="ghost" size="sm" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Map data-icon="inline-start" />作战地图
    </Button>
    <MapDialog open={open || !!anchor || (requested && state === 'failed')} trigger={trigger}
      retry={state === 'failed' ? refresh : undefined} onClose={() => { setOpen(false); changeTarget('') }}>
      {view && <view.Page rows={view.rows} anchor={anchor} onTarget={id => { setOpen(true); changeTarget(id) }} />}
    </MapDialog>
  </>
}
