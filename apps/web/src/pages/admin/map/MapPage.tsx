import { useCallback, useEffect, useMemo, useState } from 'react'
import { Search, X } from 'lucide-react'
import { PageHead } from '@/components/layout'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { type MapAnchor, parseMapAnchor, useMapAnchor } from './anchors'
import { DetailDialog } from './components/DetailDialog'
import { MapRows } from './components/MapRows'
import { filterTiles } from './filter'
import { MAP_ROWS, allTiles, tileById } from './tiles'

/** 深链落点高亮的停留时长。 */
const FLASH_MS = 2200

/** 只改写地址栏的锚点，不新增历史记录，与壳层的导航写法保持一致。 */
const replaceHash = (hash: string) => {
  window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}${hash}`)
}

/**
 * 作战地图：服务经理团队的单页面地图。
 * 版式参照变更知识地图：一行一个分区（岗位使命、工作地图、领域地图、成长路径、资料索引、资料来源），
 * 左侧是竖排的类别条，右侧的淡底模块里平铺条目；点条目看详情，带地址的直接打开原件。
 * 页内锚点可直达任意分区、模块或条目，深链与全局搜索跳转会滚到落点、高亮，条目还会直接打开详情。
 */
export default function MapPage() {
  const [query, setQuery] = useState('')
  const [flash, setFlash] = useState<string | null>(null)
  /** 详情对话框正展示的条目。 */
  const [active, setActive] = useState<string | null>(null)
  /** 输入法选词期间不筛选，避免拼音字母把整页条目都变淡。 */
  const [composing, setComposing] = useState(false)

  const filtering = !composing && query.trim() !== ''
  const hits = useMemo(() => (filtering ? filterTiles(query, allTiles()) : undefined), [filtering, query])

  /** 深链、全局搜索跳转、前进后退的落点：滚过去并高亮；条目直接打开详情，其余落点收起详情。 */
  const reveal = useCallback((anchor: MapAnchor | null) => {
    if (anchor === null) {
      setActive(null)
      return
    }
    document.getElementById(anchor.id)?.scrollIntoView({ block: anchor.kind === 'section' ? 'start' : 'center' })
    setFlash(anchor.id)
    setActive(anchor.kind === 'tile' ? anchor.id : null)
  }, [])
  useMapAnchor(reveal)

  useEffect(() => {
    if (!flash) return
    const timer = window.setTimeout(() => setFlash(null), FLASH_MS)
    return () => window.clearTimeout(timer)
  }, [flash])

  /** 点条目：原地打开详情，并把地址栏指到这一条，便于复制分享。 */
  const open = useCallback((id: string) => {
    setActive(id)
    replaceHash(`#${id}`)
  }, [])

  const close = useCallback(() => {
    setActive(null)
    if (parseMapAnchor(window.location.hash)?.kind === 'tile') replaceHash('')
  }, [])

  /** 详情里点到另一条内容：条目换成它的详情，分区或模块则收起详情后滚过去。 */
  const jump = useCallback((id: string) => {
    const anchor = parseMapAnchor(`#${id}`)
    if (!anchor) return
    reveal(anchor)
    if (anchor.kind === 'tile') replaceHash(`#${id}`)
  }, [reveal])

  return <div className="flex flex-col gap-3">
    <PageHead title="作战地图"
      desc="服务经理的岗位、工作与领域知识，一行一个分区；点条目看详情，带地址的条目直接打开原件。"
      right={<InputGroup className="w-full sm:w-72">
        <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
        <InputGroupInput value={query}
          onChange={event => setQuery(event.target.value)}
          onCompositionStart={() => setComposing(true)}
          onCompositionEnd={() => setComposing(false)}
          placeholder="筛选条目，如：变更、演练、财报" aria-label="筛选作战地图"
        />
        {query && <InputGroupAddon align="inline-end">
          <InputGroupButton size="icon-xs" aria-label="清除筛选" onClick={() => setQuery('')}><X aria-hidden /></InputGroupButton>
        </InputGroupAddon>}
      </InputGroup>}
    />
    {filtering && <p role="status" className="text-sm leading-6 text-muted-foreground">
      「{query.trim()}」命中 {hits?.size ?? 0} 个条目{hits?.size ? '，命中的词已在条目里标出。' : '，换个说法试试，例如「变更」「演练」「财报」。'}
    </p>}
    <MapRows rows={MAP_ROWS} query={filtering ? query.trim() : ''} hits={hits} active={active} flash={flash} onOpen={open} />
    <DetailDialog tile={active ? tileById(active) ?? null : null} onJump={jump} onClose={close} />
  </div>
}
