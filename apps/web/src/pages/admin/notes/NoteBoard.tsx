import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTheme } from 'next-themes'
import {
  CaptureUpdateAction,
  Excalidraw,
  convertToExcalidrawElements,
  hashElementsVersion,
  viewportCoordsToSceneCoords,
} from '@excalidraw/excalidraw'
import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type { ExcalidrawImperativeAPI } from '@excalidraw/excalidraw/types'
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Frame as FrameIcon,
  Grid2x2,
  Lock,
  Magnet,
  Maximize2,
  PanelRight,
  Unlock,
} from 'lucide-react'
import '@excalidraw/excalidraw/index.css'
import './board.css'
import { Button } from '@/components/ui/button'
import { Frame } from '@/components/reui/frame'
import { Sheet, SheetContent, SheetTitle, SheetHeader, SheetDescription } from '@/components/ui/sheet'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { boardSeed, cardHeight, cardWidth, stickyNote, type TemplateId } from './templates'
import { boardIndex, boardRows, stickyPosition } from './boardIndex'
import { BoardPanel, type Asset } from './BoardPanel'

export function newBoard(id: TemplateId) {
  return convertToExcalidrawElements(boardSeed(id))
}

const desktopQuery = '(min-width: 1200px)'

export default function NoteBoard({
  header,
  initial,
  editable,
  change,
}: {
  header: (tools?: ReactNode, views?: ReactNode) => ReactNode
  initial: readonly ExcalidrawElement[]
  editable: boolean
  change: (elements: readonly ExcalidrawElement[]) => void
}) {
  const { resolvedTheme } = useTheme()
  const api = useRef<ExcalidrawImperativeAPI | null>(null)
  const surface = useRef<HTMLDivElement>(null)
  const redraw = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(redraw.current), [])
  const version = useRef<number | undefined>(undefined)
  const [data] = useState(() => ({
    elements: initial,
    scrollToContent: true,
    appState: { currentItemFontFamily: 2, viewBackgroundColor: 'transparent' },
  }))
  const [index, setIndex] = useState(() => boardIndex(initial))
  const [wide, setWide] = useState(() => matchMedia(desktopQuery).matches)
  const [panel, setPanel] = useState(true)
  const [sheet, setSheet] = useState(false)
  const [outline, setOutline] = useState(false)
  const [grid, setGrid] = useState(true)
  const [snap, setSnap] = useState(false)
  const [locked, setLocked] = useState(false)
  const [current, setCurrent] = useState<string>()
  const [picking, setPicking] = useState(false)
  const readOnly = !editable || locked
  const steps = boardRows(index, '')
  const step = steps.findIndex((i) => i.id === current)
  useEffect(() => {
    const media = matchMedia(desktopQuery)
    function resize() {
      setWide(media.matches)
      setSheet(false)
      if (!media.matches) setLocked(false)
    }
    media.addEventListener('change', resize)
    return () => media.removeEventListener('change', resize)
  }, [])
  useEffect(() => {
    if (!editable) setLocked(false)
  }, [editable])

  // 画布宽度会随面板和平台侧栏改变。只在视口变化后重新定位，不打断正常绘制和缩放。
  useEffect(() => {
    const node = surface.current
    if (!node) return
    let frame = 0
    let width = node.clientWidth
    const observer = new ResizeObserver(() => {
      if (node.clientWidth === width || !node.clientWidth) return
      width = node.clientWidth
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        api.current?.refresh()
        fit(current)
      })
    })
    observer.observe(node)
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [current])

  function fit(id?: string) {
    const board = api.current
    if (!board || !surface.current) return
    const all = board.getSceneElements()
    if (!all.length) return
    const target = id ? all.find((el) => el.id === id) : undefined
    // 给框架名称、顶部工具栏和底部缩放控件留出空间。
    const vertical = Math.min(84, surface.current.clientHeight * 0.2)
    const side = Math.min(24, surface.current.clientWidth * 0.04)
    board.scrollToContent(target || all, {
      fitToViewport: true,
      maxZoom: 1.2,
      canvasOffsets: { top: vertical, bottom: vertical, left: side, right: side },
    })
  }

  function visit(id?: string) {
    setOutline(false)
    setSheet(false)
    setPicking(false)
    setCurrent(id)
    requestAnimationFrame(() => fit(id))
  }
  function insert(asset: Asset | 'library') {
    const board = api.current
    if (!board || readOnly) return
    setSheet(false)
    if (asset === 'library') {
      if (wide) setPanel(false)
      board.toggleSidebar({ name: 'default', tab: 'library', force: true })
    } else if (asset === 'sticky') {
      const state = board.getAppState()
      const { x, y } = viewportCoordsToSceneCoords(
        { clientX: state.offsetLeft + state.width / 2, clientY: state.offsetTop + state.height / 2 },
        state,
      )
      const position = stickyPosition(x, y, board.getSceneElements())
      const added = convertToExcalidrawElements([stickyNote(position.x, position.y)])
      const elements = [...board.getSceneElementsIncludingDeleted()]
      const frameIndex = elements.findIndex((e) => e.id === position.frameId)
      if (frameIndex < 0) elements.push(...added)
      else elements.splice(frameIndex, 0, ...added.map((e) => ({ ...e, frameId: position.frameId! })))
      board.updateScene({
        elements,
        appState: { selectedElementIds: { [added[0].id]: true } },
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      })
      if (
        (Math.abs(position.x - x) + cardWidth / 2) * state.zoom.value > state.width / 2 ||
        (Math.abs(position.y - y) + cardHeight / 2) * state.zoom.value > state.height / 2
      )
        board.scrollToContent(added)
    } else board.setActiveTool({ type: asset })
  }

  const side = (
    <BoardPanel
      key={String(readOnly)}
      index={index}
      current={current}
      visit={visit}
      insert={readOnly ? undefined : insert}
    />
  )
  const tools = (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label="导出白板"
        title="导出白板"
        disabled={outline || (!index.count && !index.frames.length)}
        onClick={() => api.current?.updateScene({ appState: { openDialog: { name: 'imageExport' } } })}
      >
        <Download />
        <span className="hidden sm:inline">导出</span>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="白板面板"
        title="白板面板"
        disabled={outline}
        aria-pressed={wide ? panel : sheet}
        onClick={() => (wide ? setPanel(!panel) : setSheet(!sheet))}
      >
        <PanelRight />
      </Button>
    </>
  )
  const views = (
    <ToggleGroup
      type="single"
      value={outline ? 'outline' : 'canvas'}
      onValueChange={(v) => {
        if (v) setOutline(v === 'outline')
      }}
      aria-label="白板视图"
      size="sm"
      variant="outline"
      spacing={0}
      className="absolute left-1/2 hidden -translate-x-1/2 xl:flex"
    >
      <ToggleGroupItem value="canvas">画布</ToggleGroupItem>
      <ToggleGroupItem value="outline">大纲</ToggleGroupItem>
    </ToggleGroup>
  )
  return (
    <>
      {header(tools, views)}
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div
          ref={surface}
          className="note-board relative isolate min-h-0 min-w-0 flex-1"
          data-grid={grid}
          inert={outline}
        >
          <Excalidraw
            langCode="zh-CN"
            theme={resolvedTheme === 'dark' ? 'dark' : 'light'}
            viewModeEnabled={readOnly}
            aiEnabled={false}
            validateEmbeddable={false}
            handleKeyboardGlobally={false}
            excalidrawAPI={(instance) => {
              api.current = instance
            }}
            initialData={data}
            UIOptions={{
              tools: { image: false },
              canvasActions: {
                changeViewBackgroundColor: false,
                loadScene: false,
                saveToActiveFile: false,
                toggleTheme: false,
              },
            }}
            onChange={(elements, state) => {
              if (state.isLoading) return
              const root = surface.current
              if (root) {
                root.style.setProperty('--grid-spacing', 20 * state.zoom.value + 'px')
                root.style.setProperty(
                  '--grid-origin',
                  state.scrollX * state.zoom.value + 'px ' + state.scrollY * state.zoom.value + 'px',
                )
              }
              setSnap(state.objectsSnapModeEnabled)
              const hash = hashElementsVersion(elements)
              if (version.current === undefined) {
                version.current = hash
                if (elements.length) fit()
                return
              }
              if (hash === version.current) return
              version.current = hash
              const active = elements.filter((e) => !e.isDeleted)
              clearTimeout(redraw.current)
              redraw.current = setTimeout(() => {
                setIndex(boardIndex(active))
                setCurrent((id) => (id && active.some((el) => el.id === id) ? id : undefined))
              }, 100)
              if (editable) change(active)
            }}
          />
          <div className="board-views absolute bottom-4 left-56 z-10 hidden gap-2 lg:flex">
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="适应画布"
              title="适应画布"
              onClick={() => visit()}
            >
              <Maximize2 />
            </Button>
            <Frame variant="inverse" spacing="xs">
              <div className="flex items-center">
                <Button
                  type="button"
                  variant={grid ? 'secondary' : 'ghost'}
                  size="icon-xs"
                  aria-label="显示网格"
                  title="显示网格"
                  aria-pressed={grid}
                  onClick={() => setGrid(!grid)}
                >
                  <Grid2x2 />
                </Button>
                {editable && (
                  <>
                    <Button
                      type="button"
                      variant={snap ? 'secondary' : 'ghost'}
                      size="icon-xs"
                      aria-label="吸附对象"
                      title="吸附对象"
                      aria-pressed={snap}
                      onClick={() => api.current?.updateScene({ appState: { objectsSnapModeEnabled: !snap } })}
                    >
                      <Magnet />
                    </Button>
                    <Button
                      type="button"
                      variant={locked ? 'secondary' : 'ghost'}
                      size="icon-xs"
                      aria-label="锁定编辑"
                      title={locked ? '恢复编辑' : '锁定编辑'}
                      aria-pressed={locked}
                      onClick={() => setLocked(!locked)}
                    >
                      {locked ? <Lock /> : <Unlock />}
                    </Button>
                  </>
                )}
              </div>
            </Frame>
          </div>
          {steps.length > 0 && (
            <div className="board-steps absolute right-4 bottom-4 z-10 hidden lg:block">
              <Frame variant="inverse" spacing="xs">
                <div className="flex items-center">
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="上一项"
                    onClick={() => visit(steps[step <= 0 ? steps.length - 1 : step - 1].id)}
                  >
                    <ChevronLeft />
                  </Button>
                  <Popover open={picking} onOpenChange={setPicking}>
                    <PopoverTrigger asChild>
                      <Button type="button" size="xs" variant="ghost" aria-label="选择画布位置">
                        <FrameIcon />
                        {step >= 0 ? step + 1 + ' / ' : ''}
                        {steps.length} {index.frames.length ? '个框架' : '个节点'}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent align="end" className="max-h-72 overflow-y-auto">
                      <Button type="button" size="sm" variant="ghost" className="justify-start" onClick={() => visit()}>
                        整个白板
                      </Button>
                      {steps.map((item) => (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          key={item.id}
                          className="min-w-0 justify-start"
                          onClick={() => visit(item.id)}
                        >
                          <span className="truncate">{item.label}</span>
                        </Button>
                      ))}
                    </PopoverContent>
                  </Popover>
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label="下一项"
                    onClick={() => visit(steps[(step + 1) % steps.length].id)}
                  >
                    <ChevronRight />
                  </Button>
                </div>
              </Frame>
            </div>
          )}
        </div>
        {wide && panel && (
          <aside inert={outline} aria-label="白板面板" className="w-72 shrink-0 border-l p-3">
            {side}
          </aside>
        )}
        {!wide && (
          <Sheet open={sheet} onOpenChange={setSheet}>
            <SheetContent>
              <SheetHeader>
                <SheetTitle>白板面板</SheetTitle>
                <SheetDescription className="sr-only">定位白板内容与查看最近修改</SheetDescription>
              </SheetHeader>
              <div className="min-h-0 flex-1 px-3 pb-3">{side}</div>
            </SheetContent>
          </Sheet>
        )}
        {outline && (
          <div className="absolute inset-0 flex flex-col bg-background">
            <div className="flex justify-end p-2 xl:hidden">
              <Button type="button" variant="outline" onClick={() => setOutline(false)}>
                返回画布
              </Button>
            </div>
            <BoardPanel index={index} current={current} visit={visit} outline />
          </div>
        )}
      </div>
    </>
  )
}
