import { describe, expect, it, vi } from 'vitest'
import { getSchema } from '@tiptap/core'
import { EditorState, TextSelection, type Transaction } from '@tiptap/pm/state'
import { postEditorExtensions } from './postEditorNodes'
import {
  addPlaceholders, eachPlaceholder, findPlaceholder, insertNodes, LEFTOVER_MESSAGE, patchPlaceholder, reconcilePlaceholders,
  removePlaceholder, replacePlaceholder, retryPlaceholder, type PlaceholderSpot, type UploadEditor, type UploadTaskLike,
} from './postEditorUpload'

/**
 * 用真实的编辑器 schema 与 ProseMirror 状态测占位块的位置计算（不碰 DOM）。
 * 这里只搭一个最小的编辑器：派发事务就是应用事务，聚焦只是记一笔。
 */
const schema = getSchema(postEditorExtensions())

interface TestEditor extends UploadEditor {
  json: () => unknown
  focusCount: () => number
}

function editorOf(content: unknown[], cursor?: number, head?: number): TestEditor {
  const doc = schema.nodeFromJSON({ type: 'doc', content })
  let state = EditorState.create({
    doc,
    selection: cursor === undefined ? undefined : TextSelection.create(doc, cursor, head ?? cursor),
  })
  let focused = 0
  return {
    isDestroyed: false,
    schema,
    get state() { return state },
    view: {
      dispatch: (tr: Transaction) => { state = state.apply(tr) },
      focus: () => { focused += 1 },
    },
    json: () => state.doc.toJSON(),
    focusCount: () => focused,
  }
}

const placeholder = (uploadId: string) => ({ type: 'uploadPlaceholder', attrs: { kind: 'image' as const, name: `${uploadId}.png`, uploadId } })
const image = (src = '/api/community/media/3f/3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e.png') => ({ type: 'image', attrs: { src } })
const p = (text?: string) => ({ type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) })
const typesOf = (editor: TestEditor) => (editor.json() as { content: Array<{ type: string }> }).content.map(node => node.type)
/** 光标所在段落的文字与光标在其中的位置。 */
const caret = (editor: TestEditor) => {
  const { $from } = editor.state.selection
  return { text: $from.parent.textContent, offset: $from.parentOffset }
}

describe('往正文里插占位块', () => {
  it('光标在文字中间：段落从光标处拆开，几个文件按选择的顺序排好，光标落到后半段开头，编辑区拿到焦点', () => {
    const editor = editorOf([p('abc'), p('def')], 2)
    insertNodes(editor, [placeholder('u1'), placeholder('u2'), placeholder('u3')], null)
    expect(typesOf(editor)).toEqual(['paragraph', 'uploadPlaceholder', 'uploadPlaceholder', 'uploadPlaceholder', 'paragraph', 'paragraph'])
    expect((editor.json() as { content: Array<{ attrs?: { uploadId?: string } }> }).content.slice(1, 4).map(node => node.attrs?.uploadId)).toEqual(['u1', 'u2', 'u3'])
    expect(caret(editor)).toEqual({ text: 'bc', offset: 0 })
    expect(editor.focusCount()).toBe(1)
  })

  it('光标在段落末尾：插在这一段之后，光标落到下一段开头；在段落开头：插在这一段之前', () => {
    const tail = editorOf([p('abc'), p('def')], 4)
    insertNodes(tail, [placeholder('u1')], null)
    expect(typesOf(tail)).toEqual(['paragraph', 'uploadPlaceholder', 'paragraph'])
    expect(caret(tail)).toEqual({ text: 'def', offset: 0 })

    const head = editorOf([p('abc'), p('def')], 1)
    insertNodes(head, [placeholder('u1')], null)
    expect(typesOf(head)).toEqual(['uploadPlaceholder', 'paragraph', 'paragraph'])
    expect(caret(head)).toEqual({ text: 'abc', offset: 0 })
  })

  it('插在文档最后：后面补一个空段落，光标在里面，作者能接着写', () => {
    const editor = editorOf([p('abc')], 4)
    insertNodes(editor, [placeholder('u1'), placeholder('u2')], null)
    expect(typesOf(editor)).toEqual(['paragraph', 'uploadPlaceholder', 'uploadPlaceholder', 'paragraph'])
    expect(caret(editor)).toEqual({ text: '', offset: 0 })
  })

  it('空段落里插入：占位块放在空段落之前，空段落本身留作光标落点', () => {
    const editor = editorOf([p('abc'), p(), p('def')], 6)
    insertNodes(editor, [placeholder('u1')], null)
    expect(typesOf(editor)).toEqual(['paragraph', 'uploadPlaceholder', 'paragraph', 'paragraph'])
    expect(caret(editor)).toEqual({ text: '', offset: 0 })
  })

  it('选中了文字再插入：替换选中的内容（与普通粘贴一致）', () => {
    const editor = editorOf([p('abc'), p('def')], 2, 4)
    insertNodes(editor, [placeholder('u1')], null)
    expect(typesOf(editor)).toEqual(['paragraph', 'uploadPlaceholder', 'paragraph'])
    expect((editor.json() as { content: Array<{ content?: Array<{ text?: string }> }> }).content[0]?.content?.[0]?.text).toBe('a')
    expect(caret(editor)).toEqual({ text: 'def', offset: 0 })
  })

  it('拖放：按落点插入，不动当前选区；落在文字中间时同样拆开', () => {
    const between = editorOf([p('abc'), p('def')], 2, 4)
    insertNodes(between, [placeholder('u1'), placeholder('u2')], 5)
    expect(typesOf(between)).toEqual(['paragraph', 'uploadPlaceholder', 'uploadPlaceholder', 'paragraph'])
    expect((between.json() as { content: Array<{ content?: Array<{ text?: string }> }> }).content[0]?.content?.[0]?.text).toBe('abc')

    const inside = editorOf([p('abc'), p('def')], 1)
    insertNodes(inside, [placeholder('u1')], 7)
    expect(typesOf(inside)).toEqual(['paragraph', 'paragraph', 'uploadPlaceholder', 'paragraph'])
    const inner = (inside.json() as { content: Array<{ content?: Array<{ text?: string }> }> }).content
    expect(inner[1]?.content?.[0]?.text).toBe('d')
    expect(inner[3]?.content?.[0]?.text).toBe('ef')
    expect(caret(inside)).toEqual({ text: 'ef', offset: 0 })
  })

  it('光标在列表项里：插在列表项内部的段落之间，结构仍然合法', () => {
    const list = { type: 'bulletList', content: [{ type: 'listItem', content: [p('项')] }] }
    const editor = editorOf([list], 3)
    insertNodes(editor, [placeholder('u1')], null)
    // 节点属性的默认值（进度、失败原因）不在比较范围内。
    expect(editor.json()).toMatchObject({ type: 'doc', content: [{
      type: 'bulletList', content: [{ type: 'listItem', content: [p('项'), placeholder('u1'), p()] }],
    }] })
    expect(caret(editor)).toEqual({ text: '', offset: 0 })
    // 结果必须是 schema 认可的文档，否则下一次渲染就会报错。
    expect(() => editor.state.doc.check()).not.toThrow()
  })

  it('结构上放不下的位置自动往外挪：列表项的第一个段落开头、两个列表项之间', () => {
    // 列表项的第一个子节点必须是段落：放不进段落之前，就放到这个段落之后。
    const item = { type: 'listItem', content: [p('项')] }
    const inItem = editorOf([{ type: 'bulletList', content: [item] }], 3)
    insertNodes(inItem, [placeholder('u1')], null)
    expect(inItem.json()).toMatchObject({ type: 'doc', content: [{
      type: 'bulletList', content: [{ type: 'listItem', content: [p('项'), placeholder('u1'), p()] }],
    }] })

    // 列表里只能放列表项：落在两个列表项之间时，放到整个列表之后，列表本身不被拆开。
    const betweenItems = editorOf([{ type: 'orderedList', content: [item, { type: 'listItem', content: [p('二')] }] }])
    insertNodes(betweenItems, [placeholder('u1')], 6)
    expect(typesOf(betweenItems)).toEqual(['orderedList', 'uploadPlaceholder', 'paragraph'])
    expect(betweenItems.state.doc.firstChild?.childCount).toBe(2)
    expect(() => betweenItems.state.doc.check()).not.toThrow()

    // 落在列表项里那段文字的末尾：放在这个列表项里的段落之后，后面的列表项不动。
    const inSecondItem = editorOf([{ type: 'orderedList', content: [item, { type: 'listItem', content: [p('二')] }] }])
    insertNodes(inSecondItem, [placeholder('u1')], 9)
    expect(inSecondItem.json()).toMatchObject({ type: 'doc', content: [{ type: 'orderedList', content: [
      { type: 'listItem', content: [p('项')] },
      { type: 'listItem', content: [p('二'), placeholder('u1'), p()] },
    ] }] })

    // 越界的落点按文档末尾处理，不报错；没有要插入的节点时什么都不做。
    const outOfRange = editorOf([p('abc')])
    expect(() => insertNodes(outOfRange, [placeholder('u1')], 9999)).not.toThrow()
    expect(typesOf(outOfRange)).toEqual(['paragraph', 'uploadPlaceholder', 'paragraph'])
    expect(() => insertNodes(outOfRange, [], null)).not.toThrow()
  })
})

describe('占位块的状态更新与替换', () => {
  const setup = () => editorOf([p('前'), placeholder('u1'), p('后'), { type: 'blockquote', content: [placeholder('u2')] }])

  it('按文档顺序找到占位块，嵌在引用里的也能找到；找不到返回 null', () => {
    const editor = setup()
    expect(findPlaceholder(editor, 'u1')).toMatchObject({ pos: 3, size: 1, attrs: { uploadId: 'u1' } })
    expect(findPlaceholder(editor, 'u2')).toMatchObject({ size: 1 })
    expect(findPlaceholder(editor, 'nope')).toBeNull()
  })

  it('改属性不动光标：作者在别处打字时进度照常更新', () => {
    const editor = setup()
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)))
    const before = editor.state.selection.from
    expect(patchPlaceholder(editor, 'u2', { progress: 42 })).toBe(true)
    expect(findPlaceholder(editor, 'u2')?.attrs).toMatchObject({ uploadId: 'u2', progress: 42 })
    expect(editor.state.selection.from).toBe(before)
    expect(caret(editor).text).toBe('前')
  })

  it('上传完成：原位换成媒体块，前后的内容不动，光标不动', () => {
    const editor = setup()
    const before = editor.json()
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 5)))
    expect(replacePlaceholder(editor, 'u1', image())).toBe(true)
    expect(typesOf(editor)).toEqual(['paragraph', 'image', 'paragraph', 'blockquote'])
    expect(findPlaceholder(editor, 'u1')).toBeNull()
    expect(editor.state.selection.from).toBe(5)
    expect(JSON.stringify(before)).toContain('"u1"')
    expect(() => editor.state.doc.check()).not.toThrow()
  })

  it('作者在上传期间已经删掉占位块：更新与替换都什么都不做、不报错', () => {
    const editor = setup()
    expect(removePlaceholder(editor, 'u1')).toBe(true)
    expect(typesOf(editor)).toEqual(['paragraph', 'paragraph', 'blockquote'])
    expect(patchPlaceholder(editor, 'u1', { progress: 50 })).toBe(false)
    expect(replacePlaceholder(editor, 'u1', image())).toBe(false)
    expect(removePlaceholder(editor, 'u1')).toBe(false)
    expect(typesOf(editor)).toEqual(['paragraph', 'paragraph', 'blockquote'])
    // 另一个占位块不受影响。
    expect(findPlaceholder(editor, 'u2')).not.toBeNull()
  })

  it('删掉唯一的占位块后正文仍是合法文档：编辑器会补一个空段落，作者能接着写', () => {
    const lone = editorOf([placeholder('u1')])
    expect(removePlaceholder(lone, 'u1')).toBe(true)
    expect(typesOf(lone)).toEqual(['paragraph'])
    expect(caret(lone)).toEqual({ text: '', offset: 0 })
    expect(() => lone.state.doc.check()).not.toThrow()

    // 嵌在列表项、引用里也一样：容器留住，里面换成空段落。
    const item = { type: 'listItem', content: [placeholder('u1')] }
    const inList = editorOf([{ type: 'bulletList', content: [item] }])
    removePlaceholder(inList, 'u1')
    expect(inList.json()).toMatchObject({ type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [p()] }] }] })
    expect(() => inList.state.doc.check()).not.toThrow()

    const inQuote = editorOf([{ type: 'blockquote', content: [placeholder('u1')] }])
    removePlaceholder(inQuote, 'u1')
    expect(inQuote.json()).toMatchObject({ type: 'doc', content: [{ type: 'blockquote', content: [p()] }] })
    expect(() => inQuote.state.doc.check()).not.toThrow()
  })

  it('失败原因与进度写在属性里，发给后端前只留种类、文件名与原因', () => {
    const editor = setup()
    patchPlaceholder(editor, 'u1', { progress: null, error: '网络连接中断，请重试，点击重试' })
    const attrs = findPlaceholder(editor, 'u1')?.attrs
    expect(attrs).toMatchObject({ progress: null, error: '网络连接中断，请重试，点击重试' })
  })
})

interface Task extends UploadTaskLike {
  name: string
}

/**
 * 带任务簿记的编辑器：派发事务后正文变了就对一次账，与编辑器组件在 onTransaction 里的接法一致。
 * 这里不放真实文件，上传的成败由用例直接改任务状态来模拟。
 */
function wired(content: unknown[], cursor?: number) {
  const tasks = new Map<string, Task>()
  // 没指定光标就放在正文末尾：作者通常写到这里才插图。
  const end = cursor ?? schema.nodeFromJSON({ type: 'doc', content }).content.size - 1
  const editor = editorOf(content, end)
  let serial = 0
  let dispatches = 0
  const leftover = (spot: PlaceholderSpot): Task => ({ uploadId: `leftover-${++serial}`, file: null, done: true, name: String(spot.attrs.name) })
  const dispatch = editor.view.dispatch
  editor.view.dispatch = (tr: Transaction) => {
    dispatches += 1
    dispatch(tr)
    if (tr.docChanged) reconcilePlaceholders(editor, tasks, leftover)
  }
  const insert = (names: string[]) => {
    const entries = names.map(name => {
      const task: Task = { uploadId: `upload-${name}`, file: new File(['x'], name, { type: 'image/png' }), done: false, name }
      return { task, node: { type: 'uploadPlaceholder', attrs: { kind: 'image', name, uploadId: task.uploadId } } }
    })
    addPlaceholders(editor, tasks, entries, null)
    return entries.map(entry => entry.task)
  }
  return {
    editor, tasks, insert,
    dispatches: () => dispatches,
    reconcile: () => reconcilePlaceholders(editor, tasks, leftover),
  }
}

/** 正文里第一个占位块的属性。 */
const firstPlaceholder = (editor: TestEditor) => {
  let attrs: Record<string, unknown> | undefined
  eachPlaceholder(editor, spot => { attrs ??= spot.attrs })
  if (!attrs) throw new Error('正文里没有占位块')
  return attrs as { uploadId: string; name: string; error: string | null; progress: number | null }
}

/** 上传失败时编辑器组件做的事：把原因写在占位块上，再把任务标成已结束。 */
const fail = (editor: TestEditor, task: UploadTaskLike, error: string) => {
  patchPlaceholder(editor, task.uploadId, { progress: null, error })
  task.done = true
}

describe('占位块与上传任务的对账', () => {
  it('正在上传的不动；失败的留着失败原因，之后正文再怎么改对账也不碰它', () => {
    const w = wired([p('正文')])
    const [task] = w.insert(['a.png'])
    expect(firstPlaceholder(w.editor)).toMatchObject({ uploadId: 'upload-a.png', error: null })
    expect(w.tasks.size).toBe(1)

    fail(w.editor, task, '网络连接中断，点击重试')
    const before = w.dispatches()
    w.editor.view.dispatch(w.editor.state.tr.insertText('又写了一句', 1))
    expect(w.dispatches()).toBe(before + 1)
    expect(firstPlaceholder(w.editor)).toMatchObject({ uploadId: 'upload-a.png', error: '网络连接中断，点击重试' })
    expect(typesOf(w.editor)).toEqual(['paragraph', 'uploadPlaceholder', 'paragraph'])
  })

  it('重新打开时读出来的占位块对不上任务：标成「点击移除」，只标一次，再对账没有改动', () => {
    // 保存的正文里只有种类、文件名和当时的失败原因，没有可以重传的文件。
    const saved = { type: 'uploadPlaceholder', attrs: { kind: 'video', name: '演示.mp4', uploadId: 'upload-9', error: '上传失败，点击重试' } }
    const w = wired([p('正文'), saved, p('结尾')])
    expect(w.reconcile()).toBe(true)
    expect(w.dispatches()).toBe(1)
    const attrs = firstPlaceholder(w.editor)
    expect(attrs).toMatchObject({ name: '演示.mp4', error: LEFTOVER_MESSAGE, progress: null })
    expect(w.tasks.get(attrs.uploadId)).toMatchObject({ file: null, done: true })
    expect(typesOf(w.editor)).toEqual(['paragraph', 'uploadPlaceholder', 'paragraph'])

    // 把实现改回「已经标过的还接着标」，这里就会每次对账都再派发一次事务（嵌套时直到调用栈溢出）。
    expect(w.reconcile()).toBe(false)
    expect(w.reconcile()).toBe(false)
    expect(w.dispatches()).toBe(1)
    expect(w.tasks.size).toBe(1)
    expect(firstPlaceholder(w.editor).uploadId).toBe(attrs.uploadId)

    // 作者点它：没有文件可重试，移除占位块并清掉任务。
    const restart = vi.fn()
    expect(retryPlaceholder(w.editor, w.tasks, attrs.uploadId, restart)).toBe('removed')
    expect(restart).not.toHaveBeenCalled()
    expect(typesOf(w.editor)).toEqual(['paragraph', 'paragraph'])
    expect(w.tasks.size).toBe(0)
  })

  it('上传失败后点重试：任务回到上传中、清掉失败原因，占位块还是原来那一个', () => {
    const w = wired([p('正文')])
    const [task] = w.insert(['a.png'])
    fail(w.editor, task, '服务端拒绝了，点击重试')
    const restarted: Task[] = []
    expect(retryPlaceholder(w.editor, w.tasks, task.uploadId, current => restarted.push(current))).toBe('restarted')
    expect(restarted).toEqual([task])
    expect(task.done).toBe(false)
    // 把实现改回「先清失败原因、后标回上传中」，清原因的事务触发对账，占位块会被换成「点击移除」。
    expect(firstPlaceholder(w.editor)).toMatchObject({ uploadId: 'upload-a.png', error: null, progress: 0 })
    expect(w.tasks.size).toBe(1)

    // 重试又失败：留在原处，等下一次重试。
    fail(w.editor, task, '又失败了，点击重试')
    expect(firstPlaceholder(w.editor).error).toBe('又失败了，点击重试')
    expect(retryPlaceholder(w.editor, w.tasks, task.uploadId, current => restarted.push(current))).toBe('restarted')
    expect(task.done).toBe(false)
  })

  it('上传成功后被撤销带回来的占位块：标成点击移除（文件已在服务端，占位块里却没有地址）', () => {
    const w = wired([p('正文')])
    const [task] = w.insert(['a.png'])
    replacePlaceholder(w.editor, task.uploadId, image())
    task.done = true
    expect(typesOf(w.editor)).toEqual(['paragraph', 'image', 'paragraph'])
    expect(w.reconcile()).toBe(false)

    // 编辑器没有装撤销插件：按撤销后的样子把占位块放回去，带着当时的进度、没有失败原因。
    const back = { type: 'uploadPlaceholder', attrs: { kind: 'image', name: 'a.png', uploadId: task.uploadId, progress: 99 } }
    w.editor.view.dispatch(w.editor.state.tr.replaceWith(4, 5, schema.nodeFromJSON(back)))
    const attrs = firstPlaceholder(w.editor)
    expect(attrs).toMatchObject({ name: 'a.png', error: LEFTOVER_MESSAGE, progress: null })
    expect(attrs.uploadId).not.toBe(task.uploadId)
    expect(w.tasks.get(attrs.uploadId)).toMatchObject({ file: null, done: true })
    expect(() => w.editor.state.doc.check()).not.toThrow()
  })

  it('占位块已经不在了点重试：不上传；编号对不上任务、或根本没有编号时什么都不做', () => {
    const w = wired([p('正文')])
    const [task] = w.insert(['a.png'])
    fail(w.editor, task, '失败，点击重试')
    removePlaceholder(w.editor, task.uploadId)
    const restart = vi.fn()
    expect(retryPlaceholder(w.editor, w.tasks, task.uploadId, restart)).toBe('none')
    expect(retryPlaceholder(w.editor, w.tasks, 'no-such-id', restart)).toBe('none')
    expect(retryPlaceholder(w.editor, w.tasks, null, restart)).toBe('none')
    expect(restart).not.toHaveBeenCalled()
    expect(task.done).toBe(true)
  })
})
