import { getSchema } from '@tiptap/react'
import { EditorState, TextSelection } from '@tiptap/pm/state'
import StarterKit from '@tiptap/starter-kit'
import { slashRange, titlePaste } from './documentEditing'
import { expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { boardSeed, documentSeed, noteKinds, templates, type TemplateId } from './templates'
import { boardIndex, boardRows, stickyPosition } from './boardIndex'
import { NoteSave, type Note } from './save'

const draft: Note = { id: 'a', revision: 0, title: '', template: 'blank-doc', content: documentSeed('blank-doc') }

it('14 个模板对应独立可编辑内容，所有连线都能找到两端', () => {
  expect(Object.keys(templates).sort()).toEqual(Object.keys(noteKinds).sort())
  expect(new Set(Object.values(templates).map((t) => t[1])).size).toBe(14)
  const seeds = new Set()
  for (const id of Object.keys(templates) as TemplateId[]) {
    if (noteKinds[id] === 'doc') {
      const doc = documentSeed(id)
      expect(doc.content.some((b) => b.type === 'paragraph')).toBe(true)
      seeds.add(JSON.stringify(doc))
    } else {
      const shapes = boardSeed(id)
      if (id !== 'blank-board') expect(shapes.some((s) => 'label' in s)).toBe(true)
      for (const s of shapes)
        if (s.type === 'arrow') {
          expect(shapes.some((e) => e.id === s.start?.id)).toBe(true)
          expect(shapes.some((e) => e.id === s.end?.id)).toBe(true)
        }
      seeds.add(JSON.stringify(shapes))
    }
  }
  expect(seeds.size).toBe(14)
})

it('没有修改时退出不建笔记，保存中连续输入只补存最新版本', async () => {
  const write = vi.fn(async (n: Note) => ({ ...n, revision: n.revision + 1 }))
  const save = new NoteSave(draft, write, () => {})
  await save.flush()
  expect(write).not.toHaveBeenCalled()
  save.edit({ title: '一' })
  const first = save.flush()
  save.edit({ title: '二' })
  save.edit({ title: '三' })
  expect(save.flush()).toBe(first)
  expect(await first).toBe(true)
  expect(write.mock.calls.map(([n]) => [n.revision, n.title])).toEqual([
    [0, '一'],
    [1, '三'],
  ])
  expect(save.dirty).toBe(false)
})

it.each([409, 404])('失败保留输入，重试遇到冲突或原笔记被删除（%i）可另存副本', async (status) => {
  const write = vi
    .fn(async (n: Note) => ({ ...n, revision: n.revision + 1 }))
    .mockRejectedValueOnce(new Error())
    .mockRejectedValueOnce(new ApiError('冲突', status))
  const save = new NoteSave({ ...draft, revision: 3 }, write, () => {})
  save.edit({ title: '原稿' })
  expect(await save.flush()).toBe(false)
  expect(save.dirty).toBe(true)
  expect(await save.flush()).toBe(false)
  expect(save.status).toBe('conflict')
  save.edit({ title: '续写' })
  await save.flush()
  expect(write).toHaveBeenCalledTimes(2)
  expect(await save.copy('b')).toBe(true)
  expect(save.note).toMatchObject({ title: '续写 副本', id: 'b', revision: 1 })
})

function atText(text: string, start: number, end = start, block = 'paragraph') {
  const schema = getSchema([StarterKit])
  const doc = schema.node('doc', null, [schema.node(block, null, [schema.text(text)])])
  return EditorState.create({ doc, selection: TextSelection.create(doc, start + 1, end + 1) })
}

it('粘贴标题转为单行，按选区空余长度截断且不拆分表情', () => {
  expect(titlePaste('例会\r\n第\t二期', atText('原稿', 2))).toBe('例会 第 二期')
  const full = '稿'.repeat(120)
  expect(titlePaste('修改', atText(full, 0))).toBe('')
  expect(titlePaste('A😀', atText(full, 7, 9))).toBe('A')
  expect(titlePaste('A😀', atText(full, 7, 10))).toBe('A😀')
})

it('格式命令只消耗独占一段的 /，不改写路径、标题或选中的文字', () => {
  const command = atText('/', 1)
  const range = slashRange(command)!
  expect(command.tr.delete(range.from, range.to).doc.textContent).toBe('')
  expect(slashRange(atText('/', 0))).toBeUndefined()
  expect(slashRange(atText('/', 0, 1))).toBeUndefined()
  expect(slashRange(atText('/notes', 1))).toBeUndefined()
  expect(slashRange(atText('/', 1, 1, 'heading'))).toBeUndefined()
})

it('导航优先使用实际框架，按文字搜索定位容器，排除删除项且不重复统计绑定文字', () => {
  const elements = (
    [
      { type: 'frame', id: 'f', name: '会议' },
      { type: 'rectangle', id: 'r', frameId: 'f' },
      { type: 'text', id: 't', text: '方案 A', containerId: 'r', frameId: 'f' },
      { type: 'text', id: 'd', text: '方案 B', isDeleted: true },
      { type: 'text', id: 's', text: '日程' },
    ] as const
  ).map((el) => ({ frameId: null, updated: 1, isDeleted: false, ...el }))
  const index = boardIndex(elements)
  expect(index.count).toBe(2)
  expect(boardRows(index, '')).toMatchObject([{ id: 'f', label: '会议', count: 1 }])
  expect(boardRows(index, ' 方案 a ')).toMatchObject([{ id: 'r', label: '方案 A' }])
  expect(boardRows(index, '方案 B')).toHaveLength(0)
  expect(boardRows(boardIndex(elements.slice(1)), '').map((i) => i.label)).toEqual(['方案 A', '日程'])
  expect(boardRows(boardIndex([]), '')).toEqual([])
})

it('空白处直接插入便签，中心有内容时寻找空位', () => {
  expect(stickyPosition(100, 80, [])).toEqual({ x: 100, y: 80 })
  const pos = stickyPosition(100, 80, [{ x: 0, y: 0, width: 200, height: 160 }])
  expect(pos.x - 120 >= 200 || pos.x + 120 <= 0 || pos.y + 38 <= 0 || pos.y - 38 >= 160).toBe(true)
})

it('框架内的图形和连线都有唯一归属，空白模板仅保留空框架', () => {
  for (const id of Object.keys(templates) as TemplateId[]) {
    if (noteKinds[id] !== 'board' || id === 'mind-map') continue
    const scene = boardSeed(id)
    const frame = scene.find((s) => s.type === 'frame')
    if (!frame) throw new Error(id)
    const children = scene.filter((s) => s !== frame)
    expect(frame.children).toEqual(children.map((s) => s.id))
    expect(new Set(frame.children).size).toBe(children.length)
    for (const s of children) {
      if (s.type !== 'rectangle' && s.type !== 'diamond') continue
      expect(s.x).toBeGreaterThanOrEqual(frame.x!)
      expect(s.y).toBeGreaterThanOrEqual(frame.y!)
      expect(s.x + s.width!).toBeLessThanOrEqual(frame.x! + frame.width!)
      expect(s.y + s.height!).toBeLessThanOrEqual(frame.y! + frame.height!)
    }
  }
  expect(boardSeed('blank-board')).toMatchObject([{ type: 'frame', children: [] }])
})

it('流程图的否分支经修正节点回到是分支的下一步', () => {
  const arrows = boardSeed('flowchart').flatMap((s) => (s.type === 'arrow' ? [s] : []))
  const yes = arrows.find((s) => s.label?.text === '是')
  const no = arrows.find((s) => s.label?.text === '否')
  expect(yes?.start?.id).toBeTruthy()
  expect(no?.start?.id).toBe(yes?.start?.id)
  const join = arrows.find((s) => s.start?.id === no?.end?.id)
  expect(join?.end?.id).toBe(yes?.end?.id)
  expect(join?.points).toHaveLength(3)
})

it('空白框架内可以直接放入便签，不会被推到框外', () => {
  expect(stickyPosition(360, 185, [{ type: 'frame', id: 'empty', x: -40, y: -40, width: 800, height: 450 }])).toEqual({
    x: 360,
    y: 185,
    frameId: 'empty',
  })
})

it('斜杠命令支持中英文搜索，仅消费整段命令，不吞掉后面的文字或路径', () => {
  expect(slashRange(atText('/标题2', 4))).toMatchObject({ from: 1, to: 5, query: '标题2' })
  expect(slashRange(atText('/hea', 4))).toMatchObject({ query: 'hea' })
  expect(slashRange(atText('/foo/bar', 8))).toBeUndefined()
  expect(slashRange(atText('a/b', 3))).toBeUndefined()
  expect(slashRange(atText('/code', 5, 5, 'codeBlock'))).toBeUndefined()
})

it('复盘总结包含引言、两组要点、可勾选的行动和空行，项目简报含指标表', () => {
  expect(documentSeed('retro-summary').content.map((b) => b.type)).toEqual([
    'paragraph',
    'heading',
    'bulletList',
    'heading',
    'bulletList',
    'heading',
    'taskList',
    'paragraph',
  ])
  expect(documentSeed('product-brief').content.some((b) => b.type === 'table')).toBe(true)
})
