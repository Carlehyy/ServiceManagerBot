import type { RefObject } from 'react'
import { DialogContent } from '@/components/dialog-content'
import { Dialog } from '@/components/ui/dialog'
import { parseMapAnchor } from './anchors'
import MapPage from './MapPage'

export default function MapDialog({ open, target, trigger, onTarget, onClose }: {
  open: boolean
  target: string
  trigger: RefObject<HTMLButtonElement | null>
  onTarget: (id: string) => void
  onClose: () => void
}) {
  const anchor = parseMapAnchor(target)
  return <Dialog open={open || !!anchor} onOpenChange={next => { if (!next) onClose() }}>
    <DialogContent className="flex flex-col overflow-hidden sm:max-w-[min(1216px,calc(100%-2rem))]"
      returnFocusTo={() => trigger.current}>
      <MapPage anchor={anchor} onTarget={onTarget} />
    </DialogContent>
  </Dialog>
}
