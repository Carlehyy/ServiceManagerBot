import { useState } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Field, FieldGroup, FieldLabel, FieldDescription } from '@/components/ui/field'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { RequiredMark } from '@/components/required-mark'
import { tileById } from '../map/tiles'
import type { TeamMap, TeamModule, TeamTile } from '../../../../../smbot/src/admin/team-contract'
import { newId } from './mapCsv'

export type Position = [number, number, number]
export type Confirm = (title: string, description: string, run: () => void) => void

const newTile = (): TeamTile => ({ id: newId(), label: '新条目', description: '', links: [], keepDetails: false })
const newModule = (): TeamModule => ({ id: newId(), label: '新模块', note: '', tiles: [newTile()] })
const newSection = (): TeamMap[number] => ({ id: newId(), label: '新分区', modules: [newModule()] })

function Level({ label, items, index, limit, choose, update, add, confirm }: {
  label: string
  items: { id: string; label: string }[]
  index: number
  limit: number
  choose: (index: number) => void
  update: (operation: 'up' | 'down' | 'delete') => void
  add: () => void
  confirm: Confirm
}) {
  return <Field>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <FieldLabel htmlFor={'pick-' + label}>{label}</FieldLabel>
      <div className="flex items-center gap-1">
        <Button type="button" size="icon-xs" variant="ghost" aria-label={'上移' + label}
          disabled={index === 0} onClick={() => update('up')}><ArrowUp /></Button>
        <Button type="button" size="icon-xs" variant="ghost" aria-label={'下移' + label}
          disabled={index === items.length - 1} onClick={() => update('down')}><ArrowDown /></Button>
        <Button type="button" size="icon-xs" variant="ghost" aria-label={'删除' + label} disabled={items.length === 1}
          onClick={() => confirm('删除' + label + '？', '将从草稿中移除「' + items[index].label + '」及其全部内容。', () => update('delete'))}><Trash2 /></Button>
        <Button type="button" size="xs" variant="outline" aria-label={'新增' + label} disabled={items.length >= limit} onClick={add}>
          <Plus data-icon="inline-start" />新增
        </Button>
      </div>
    </div>
    <Select value={items[index].id} onValueChange={id => choose(items.findIndex(item => item.id === id))}>
      <SelectTrigger id={'pick-' + label} className="w-full min-w-0"><SelectValue /></SelectTrigger>
      <SelectContent>{items.map((item, n) => <SelectItem key={item.id} value={item.id}>{item.label || '未命名' + label + (n + 1)}</SelectItem>)}</SelectContent>
    </Select>
  </Field>
}

export function MapEditor({ map, setMap, position, select, confirm }: {
  map: TeamMap
  setMap: (next: TeamMap) => void
  position: Position
  select: (pos: Position) => void
  confirm: Confirm
}) {
  const [i, j, k] = position
  const row = map[i]
  const group = row.modules[j]
  const tile = group.tiles[k]
  const [moving, setMoving] = useState(false)
  const canMove = group.tiles.length > 1 && map.some(r => r.modules.some(m => m !== group && m.tiles.length < 200))
  const change = (apply: (rows: TeamMap, section: TeamMap[number], module: TeamModule, entry: TeamTile) => void) => {
    const copy = structuredClone(map)
    const section = copy[i]
    const module = section.modules[j]
    apply(copy, section, module, module.tiles[k])
    setMap(copy)
  }
  const pick = (pos: Position) => { setMoving(false); select(pos) }
  const reorder = (level: number, operation: 'up' | 'down' | 'delete') => {
    change((rows, section, module) => {
      const list: { id: string }[] = [rows, section.modules, module.tiles][level]
      const from = position[level]
      const [entry] = list.splice(from, 1)
      const next = [...position] as Position
      if (operation === 'delete') {
        next[level] = Math.min(from, list.length - 1)
        next.fill(0, level + 1)
      } else {
        next[level] = from + (operation === 'up' ? -1 : 1)
        list.splice(next[level], 0, entry)
      }
      pick(next)
    })
  }

  return <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(16rem,1fr)_minmax(0,2fr)]">
    <Frame spacing="sm" className="min-w-0">
      <FrameHeader><FrameTitle>地图结构</FrameTitle></FrameHeader>
      <FramePanel className="min-w-0">
        <FieldGroup>
          <Level label="分区" items={map} index={i} limit={40} confirm={confirm} choose={n => pick([n, 0, 0])}
            update={op => reorder(0, op)} add={() => { setMap([...map, newSection()]); pick([map.length, 0, 0]) }} />
          <Level label="模块" items={row.modules} index={j} limit={40} confirm={confirm} choose={n => pick([i, n, 0])}
            update={op => reorder(1, op)} add={() => { change((_, r) => r.modules.push(newModule())); pick([i, row.modules.length, 0]) }} />
          <Level label="条目" items={group.tiles} index={k} limit={200} confirm={confirm} choose={n => pick([i, j, n])}
            update={op => reorder(2, op)} add={() => { change((_, _r, m) => m.tiles.push(newTile())); pick([i, j, group.tiles.length]) }} />
          {canMove &&
            <Button type="button" size="sm" variant="outline" onClick={() => setMoving(!moving)}>{moving ? '取消移动' : '移动到其他模块'}</Button>}
          {moving && canMove && <Field>
            <FieldLabel htmlFor="destination">目标模块</FieldLabel>
            <Select value="" onValueChange={id => {
              const a = map.findIndex(r => r.modules.some(m => m.id === id))
              const b = map[a].modules.findIndex(m => m.id === id)
              change((rows, _r, m) => rows[a].modules[b].tiles.push(...m.tiles.splice(k, 1)))
              pick([a, b, map[a].modules[b].tiles.length])
            }}>
              <SelectTrigger className="w-full" id="destination"><SelectValue placeholder="选择目标模块" /></SelectTrigger>
              <SelectContent>{map.flatMap(r => r.modules.filter(m => m !== group).map(m =>
                <SelectItem key={m.id} value={m.id} disabled={m.tiles.length >= 200}>{r.label} › {m.label}</SelectItem>))}</SelectContent>
            </Select>
          </Field>}
        </FieldGroup>
      </FramePanel>
    </Frame>
    <Frame spacing="sm" className="min-w-0">
      <FrameHeader><FrameTitle>编辑内容</FrameTitle></FrameHeader>
      <FramePanel>
        <FieldGroup>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field><FieldLabel htmlFor="row-name">分区名称<RequiredMark /></FieldLabel>
              <Input id="row-name" required maxLength={80} value={row.label} onChange={e => change((_, r) => { r.label = e.target.value })} /></Field>
            <Field><FieldLabel htmlFor="module-name">模块名称<RequiredMark /></FieldLabel>
              <Input id="module-name" required maxLength={80} value={group.label} onChange={e => change((_, _r, m) => { m.label = e.target.value })} /></Field>
          </div>
          <Field><FieldLabel htmlFor="module-note">模块说明</FieldLabel>
            <Input id="module-note" maxLength={120} value={group.note} onChange={e => change((_, _r, m) => { m.note = e.target.value })} /></Field>
          <Field><FieldLabel htmlFor="tile-name">条目名称<RequiredMark /></FieldLabel>
            <Input id="tile-name" required maxLength={80} value={tile.label} onChange={e => change((_, _r, _m, t) => { t.label = e.target.value })} /></Field>
          <Field><FieldLabel htmlFor="tile-description">版块介绍<RequiredMark /></FieldLabel>
            <Textarea id="tile-description" required maxLength={4000} value={tile.description} onChange={e => change((_, _r, _m, t) => { t.description = e.target.value })} />
          </Field>
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium">跳转链接</h3>
              <Button type="button" variant="outline" size="sm" disabled={tile.links.length >= 8}
                onClick={() => change((_, _r, _m, t) => t.links.push({ label: '', url: '' }))}><Plus data-icon="inline-start" />添加链接</Button>
            </div>
            {tile.links.map((link, n) => <div key={n} className="flex min-w-0 items-end gap-2">
              <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-[1fr_2fr]">
                <Field><FieldLabel htmlFor={'label-' + n}>链接名称<RequiredMark /></FieldLabel>
                  <Input id={'label-' + n} required maxLength={80} value={link.label} onChange={e => change((_, _r, _m, t) => { t.links[n].label = e.target.value })} /></Field>
                <Field><FieldLabel htmlFor={'url-' + n}>跳转地址<RequiredMark /></FieldLabel>
                  <Input id={'url-' + n} required maxLength={2048} placeholder="https:// 或 /knowledge" value={link.url} onChange={e => change((_, _r, _m, t) => { t.links[n].url = e.target.value })} /></Field>
              </div>
              <Button type="button" variant="ghost" size="icon" aria-label={'删除链接 ' + (n + 1)}
                onClick={() => confirm('删除链接？', '发布后成员将看不到这条链接。', () => change((_, _r, _m, t) => t.links.splice(n, 1)))}><Trash2 /></Button>
            </div>)}
          </div>
          {tileById(tile.id) && <Field>
            <FieldLabel><Switch checked={tile.keepDetails} onCheckedChange={v => change((_, _r, _m, t) => { t.keepDetails = v })} />保留内置详情</FieldLabel>
            <FieldDescription>在介绍和链接下方显示原条目的资料与出处</FieldDescription>
          </Field>}
        </FieldGroup>
      </FramePanel>
    </Frame>
  </div>
}
