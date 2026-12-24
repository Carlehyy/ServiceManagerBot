/**
 * 作战地图搜索浮层：输入关键词后按分区列出条目，点选结果交给页面滚动定位并高亮。
 * 输入框随浮层卸载而清空；输入法选词期间保留上一次结果，避免拼音字母造成结果跳动。
 */
import { useContext, useRef, useState } from 'react'
import { Search } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { MapIdPrefix } from './bits'
import { groupHits } from '../filter'
import { MAP_ROWS, type MapRow } from '../tiles'

export function MapSearch({ onPick, rows }: { onPick: (id: string) => void; rows: readonly MapRow[] }) {
  const prefix = useContext(MapIdPrefix)
  const moduleTitles = new Map(rows.flatMap(row => row.lines.flat().flatMap(module =>
    module.tiles.map(tile => [tile.id, module.title] as const)
  )))
  const [open, setOpen] = useState(false)

  /** 最近一次实际用于筛选的关键词，只参与零命中提示。 */
  const [term, setTerm] = useState('')
  const composing = useRef(false)
  const picked = useRef<string | null>(null)

  const updateResults = (value: string) => setTerm(value.trim())

  const changeOpen = (next: boolean) => {
    if (next) {
      composing.current = false
      picked.current = null
      setTerm('')
    }
    setOpen(next)
  }

  /** 先让页面滚到落点，再关闭浮层；关闭后的焦点处理读取 picked。 */
  const pick = (id: string) => {
    picked.current = id
    onPick(id)
    setOpen(false)
  }

  return <Popover open={open} onOpenChange={changeOpen}>
    <PopoverTrigger asChild>
      <Button
        type="button"
        variant="outline"
        className="w-full justify-start gap-2 font-normal sm:w-72"
      >
        <Search data-icon="inline-start" aria-hidden />
        <span className="truncate text-muted-foreground">{rows === MAP_ROWS ? '搜索条目，如：变更、演练、财报' : '搜索条目或介绍'}</span>
      </Button>
    </PopoverTrigger>
    <PopoverContent
      align="end"
      className="w-80"
      onCloseAutoFocus={event => {
        const id = picked.current
        if (id === null) return
        event.preventDefault()
        document.getElementById(prefix + id)?.focus({ preventScroll: true })
        picked.current = null
      }}
    >
      {/* cmdk 给输入框的可访问名称取自根节点的 label：不给就是空标签，输入框上的 aria-label 会被它盖住。 */}
      <Command shouldFilter={false} label="搜索条目">
        <CommandInput
          placeholder="搜索条目"
          aria-label="搜索条目"
          onValueChange={value => { if (!composing.current) updateResults(value) }}
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={event => {
            composing.current = false
            updateResults(event.currentTarget.value)
          }}
        />
        <CommandList label="搜索结果">
          <CommandEmpty>没有找到「{term}」，请换个关键词</CommandEmpty>
          {groupHits(term, rows).map(group => <CommandGroup key={group.row.id} heading={group.row.label}>
            {group.tiles.map(tile => <CommandItem key={tile.id} value={tile.id} onSelect={() => pick(tile.id)}>
              <span className="min-w-0 flex-1 truncate">
                {tile.index !== undefined && <span className="me-1.5 font-numeric text-xs font-semibold">{tile.index}</span>}
                {tile.label}
              </span>
              <span className="max-w-1/2 truncate text-xs text-muted-foreground">{moduleTitles.get(tile.id)}</span>
            </CommandItem>)}
          </CommandGroup>)}
        </CommandList>
      </Command>
    </PopoverContent>
  </Popover>
}
