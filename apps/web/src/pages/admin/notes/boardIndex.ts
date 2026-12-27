import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'

import { cardWidth, cardHeight } from './templates'

type IndexedElement = Pick<ExcalidrawElement, 'id' | 'updated' | 'type' | 'isDeleted' | 'frameId'> & {
  name?: string | null
  text?: string
  containerId?: string | null
}

export type BoardItem = {
  id: string
  label: string
  updated: number
  count: number
  frame: boolean
}

/** 框架是导航单元。没有框架的白板也可以通过文字定位，绑定文字和容器只显示一次。 */
export function boardIndex(elements: readonly IndexedElement[]) {
  const frames: BoardItem[] = []
  const labels: BoardItem[] = []
  const children = new Map<string, number>()
  let count = 0
  for (const el of elements) {
    if (el.isDeleted) continue
    if (el.type === 'frame') {
      frames.push({
        id: el.id,
        label: el.name?.trim() || '框架 ' + (frames.length + 1),
        updated: el.updated,
        frame: true,
        count: 0,
      })
      continue
    }
    if (el.type === 'text' && el.text?.trim()) {
      labels.push({ id: el.containerId || el.id, label: el.text.trim(), updated: el.updated, frame: false, count: 1 })
    }
    if (el.type === 'text' && el.containerId) continue
    count++
    if (el.frameId) children.set(el.frameId, (children.get(el.frameId) || 0) + 1)
  }
  for (const frame of frames) frame.count = children.get(frame.id) || 0
  return { frames, labels, count }
}

export function boardRows(index: ReturnType<typeof boardIndex>, query: string) {
  const q = query.trim().toLowerCase()
  return q
    ? [...index.frames, ...index.labels].filter((item) => item.label.toLowerCase().includes(q))
    : index.frames.length
      ? index.frames
      : index.labels
}

/** 先尝试视口中心，再向四周寻找不覆盖现有内容的便签位置。 */
export function stickyPosition(
  x: number,
  y: number,
  elements: readonly (Pick<ExcalidrawElement, 'x' | 'y' | 'width' | 'height'> & { type?: string; id?: string })[],
) {
  const halfW = cardWidth / 2
  const halfH = cardHeight / 2
  const frames = elements.filter((e) => e.type === 'frame')
  const objects = elements.filter((e) => e.type !== 'frame')
  for (let ring = 0; ring <= 4; ring++) {
    for (let row = -ring; row <= ring; row++) {
      for (let col = ring; col >= -ring; col--) {
        if (Math.max(Math.abs(row), Math.abs(col)) !== ring) continue
        const cx = x + col * (cardWidth + 16)
        const cy = y + row * (cardHeight + 16)
        if (
          objects.some(
            (e) =>
              cx + halfW + 8 > e.x &&
              cx - halfW - 8 < e.x + e.width &&
              cy + halfH + 8 > e.y &&
              cy - halfH - 8 < e.y + e.height,
          )
        )
          continue
        const frame = frames.find(
          (e) => cx - halfW >= e.x && cy - halfH >= e.y && cx + halfW <= e.x + e.width && cy + halfH <= e.y + e.height,
        )
        if (frame) return { x: cx, y: cy, frameId: frame.id }
        if (
          frames.every(
            (e) =>
              cx + halfW <= e.x || cx - halfW >= e.x + e.width || cy + halfH <= e.y || cy - halfH >= e.y + e.height,
          )
        )
          return { x: cx, y: cy }
      }
    }
  }
  return { x, y }
}
