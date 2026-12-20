/**
 * 编辑区里上传占位块的位置计算与任务簿记：插在哪里、怎么改状态、上传完成后怎么原位换成媒体块、怎么删，
 * 以及占位块与上传任务怎么对账、作者点了之后怎么重试。
 *
 * 只依赖 ProseMirror 的文档与事务（不碰 DOM），所以能在 node 环境里用真实的编辑器 schema 测；
 * Tiptap 的 Editor 直接满足 UploadEditor，编辑器组件把这些函数接上去就行。
 */
import { Fragment, type Schema, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'

/** 上传流程用到的编辑器能力。 */
export interface UploadEditor {
  isDestroyed: boolean
  schema: Schema
  /** 当前编辑器状态：每次派发事务后都是新的。 */
  readonly state: EditorState
  view: { dispatch: (transaction: Transaction) => void; focus: () => void }
}

export interface PlaceholderSpot {
  /** 占位块在文档里的位置（块之前）。 */
  pos: number
  /** 占位块占的位置数（没有内容的块节点是 1）。 */
  size: number
  attrs: Record<string, unknown>
}

/**
 * 上传任务里对账与重试要看的部分；编辑器组件用的任务类型在此基础上带文件句柄等运行时信息。
 *
 * 状态只有这么几种，对账靠它们判断，不靠占位块的显示文字：
 * - `done === false`：正在上传；
 * - `done === true`、有文件、占位块带失败原因：失败，等作者点重试；
 * - `done === true`、有文件、没有失败原因：上传成功后被撤销带回来的（文件已在服务端，但没有地址可填）；
 * - 没有文件：已经标成「刷新前留下的」。
 */
export interface UploadTaskLike {
  uploadId: string
  /** 没有文件的任务只能移除占位块，不能重试。 */
  file: File | null
  /** 已经出结果（成功、失败或中止）。 */
  done: boolean
}

/** 刷新前没传完的占位块：文件已经不在了，只能移除后重新插入。 */
export const LEFTOVER_MESSAGE = '上传没有完成，点击移除后重新插入'

/** 按文档顺序访问每个上传占位块。 */
export function eachPlaceholder(editor: Pick<UploadEditor, 'state'>, visit: (spot: PlaceholderSpot) => void): void {
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'uploadPlaceholder') return
    visit({ pos, size: node.nodeSize, attrs: node.attrs as Record<string, unknown> })
    return false
  })
}

/** 找某个上传占位块；作者已经把它删了（或撤销把它带走了）时返回 null。 */
export function findPlaceholder(editor: Pick<UploadEditor, 'state'>, uploadId: string): PlaceholderSpot | null {
  let found: PlaceholderSpot | null = null
  eachPlaceholder(editor, spot => {
    if (found === null && spot.attrs.uploadId === uploadId) found = spot
  })
  return found
}

/** 只改占位块的属性，不动光标：上传进度更新时作者可能正在别处打字。占位块已经不在了返回 false。 */
export function patchPlaceholder(editor: UploadEditor, uploadId: string, patch: Record<string, unknown>): boolean {
  const spot = findPlaceholder(editor, uploadId)
  if (!spot) return false
  editor.view.dispatch(editor.state.tr.setNodeMarkup(spot.pos, undefined, { ...spot.attrs, ...patch }))
  return true
}

/** 上传完成：原位换成媒体块。占位块已经不在了就什么都不做（传上去的文件没有帖子引用，稍后会被清理）。 */
export function replacePlaceholder(editor: UploadEditor, uploadId: string, node: Record<string, unknown>): boolean {
  const spot = findPlaceholder(editor, uploadId)
  if (!spot) return false
  const tr = editor.state.tr
  tr.replaceWith(spot.pos, spot.pos + spot.size, editor.schema.nodeFromJSON(node as unknown as JSON))
  tr.scrollIntoView()
  editor.view.dispatch(tr)
  return true
}

/** 删掉占位块（刷新前留下的、撤销后带回来的：没有文件可重试）。 */
export function removePlaceholder(editor: UploadEditor, uploadId: string): boolean {
  const spot = findPlaceholder(editor, uploadId)
  if (!spot) return false
  editor.view.dispatch(editor.state.tr.delete(spot.pos, spot.pos + spot.size))
  return true
}

/** 这个位置能不能原样放进这些节点（结构上放不放得下，比如列表项的第一个子节点必须是段落）。 */
function fits(doc: ProseMirrorNode, pos: number, fragment: Fragment): boolean {
  const $pos = doc.resolve(pos)
  return $pos.parent.canReplace($pos.index(), $pos.index(), fragment)
}

/**
 * 插入点的候选位置（按优先顺序），都是「块与块之间」：
 * - 光标在文字中间：先把这一块从光标处拆开，插在前后两半之间；
 * - 在块的末尾：插在块之后（写完一段再插图，图在下面）；
 * - 在块的开头或空段落里：插在块之前，空段落本身留作光标落点。
 * 有的位置结构上放不下（比如列表项的第一个子节点必须是段落、列表里只能放列表项），
 * 所以最后逐层往外补上「放在哪一层祖先之后」的候选，调用方挑第一个放得下的。
 */
function candidates(tr: Transaction, pos: number, fragment: Fragment): number[] {
  const $pos = tr.doc.resolve(pos)
  let preferred: number[]
  // 落点在块与块之间（顶层、列表里、引用里）：原位插入；放不下再往外挪，不拆开列表。
  if ($pos.depth === 0 || !$pos.parent.isTextblock) preferred = [pos]
  else {
    const start = $pos.before()
    const end = $pos.after()
    // 空段落优先当作「在开头」：占位块放在它前面，空段落留作光标落点。
    if ($pos.parent.content.size === 0) preferred = [start, end]
    else if (pos === end - 1) preferred = [end]
    else if (pos === start + 1) preferred = [start, end]
    else {
      tr.split(pos)
      // 拆开之后，前一半的末尾之后就是两半之间。
      preferred = [tr.mapping.map(pos, -1) + 1]
    }
  }
  const outer: number[] = []
  for (let depth = Math.max(1, $pos.depth); depth >= 1; depth--) {
    const after = $pos.after(depth)
    if (after <= tr.doc.content.size && fits(tr.doc, after, fragment)) outer.push(after)
  }
  return [...preferred, ...outer]
}

/**
 * 把若干块节点一次插进正文，光标落到最后一块之后的段落里，编辑区获得焦点。
 * 没有指定位置就插在光标处，选中了内容时替换选中的（与普通粘贴一致）；指定位置用于拖放。
 * 插到了所在容器的末尾时，后面补一个空段落：光标有地方落，作者能接着写。
 *
 * 必须一次插完：拆分段落会改变后面的位置，在同一个事务里逐个插入会顺序颠倒。
 */
export function insertNodes(editor: UploadEditor, specs: Record<string, unknown>[], at: number | null): void {
  if (specs.length === 0) return
  const { from, to } = editor.state.selection
  const tr = editor.state.tr
  if (at === null && from !== to) tr.delete(from, to)
  const nodes = specs.map(spec => editor.schema.nodeFromJSON(spec as unknown as JSON))
  const fragment = Fragment.from(nodes)
  // 拖放落点越界时退回光标处。
  const target = at === null ? from : Math.min(Math.max(at, 0), tr.doc.content.size)
  const options = candidates(tr, target, fragment)
  const insertAt = options.find(pos => fits(tr.doc, pos, fragment)) ?? options[0]!
  tr.insert(insertAt, fragment)
  let cursor = insertAt + fragment.size
  const $cursor = tr.doc.resolve(cursor)
  if ($cursor.parentOffset >= $cursor.parent.content.size) {
    tr.insert(cursor, editor.schema.nodes.paragraph.create())
    cursor += 1
  }
  tr.setSelection(TextSelection.near(tr.doc.resolve(cursor)))
  tr.scrollIntoView()
  editor.view.dispatch(tr)
  editor.view.focus()
}

const taskOf = <T extends UploadTaskLike>(tasks: Map<string, T>, spot: PlaceholderSpot): T | undefined =>
  typeof spot.attrs.uploadId === 'string' ? tasks.get(spot.attrs.uploadId) : undefined

const hasError = (spot: PlaceholderSpot) => typeof spot.attrs.error === 'string' && spot.attrs.error !== ''

/** 占位块的状态已经明确，对账不用管：正在上传、失败等重试、已经标成刷新前留下的。 */
function settled(task: UploadTaskLike | undefined, spot: PlaceholderSpot): boolean {
  if (!task) return false
  return !task.done || !task.file || hasError(spot)
}

/**
 * 把一批文件登记成任务并在正文里放上占位块。
 * 必须先登记再插入：插入的事务一派发就会对账，对账时对不上任务的占位块会被当成刷新前留下的。
 */
export function addPlaceholders<T extends UploadTaskLike>(
  editor: UploadEditor, tasks: Map<string, T>, entries: ReadonlyArray<{ task: T; node: Record<string, unknown> }>, at: number | null,
): void {
  for (const { task } of entries) tasks.set(task.uploadId, task)
  insertNodes(editor, entries.map(entry => entry.node), at)
}

/** 正在对账的编辑器：对账派发的事务会同步再触发一次对账，不嵌套执行。 */
const reconciling = new WeakSet<object>()

/**
 * 对账：把该标成「刷新前留下的」占位块标出来，给每个登记一个没有文件的任务。
 * 要标的只有对不上任务的（重新打开时从保存的正文里读出来的）和上传成功后被撤销带回来的；
 * 其余状态都不动，所以对账派发的事务再触发一次对账时已经没有事可做，不会循环。
 * 改动了正文时返回 true。
 */
export function reconcilePlaceholders<T extends UploadTaskLike>(
  editor: UploadEditor, tasks: Map<string, T>, newLeftover: (spot: PlaceholderSpot) => T,
): boolean {
  if (reconciling.has(editor)) return false
  const leftovers: PlaceholderSpot[] = []
  eachPlaceholder(editor, spot => {
    if (!settled(taskOf(tasks, spot), spot)) leftovers.push(spot)
  })
  if (leftovers.length === 0) return false
  reconciling.add(editor)
  try {
    const tr = editor.state.tr
    for (const spot of leftovers) {
      const task = newLeftover(spot)
      tasks.set(task.uploadId, task)
      tr.setNodeMarkup(spot.pos, undefined, { ...spot.attrs, uploadId: task.uploadId, progress: null, error: LEFTOVER_MESSAGE })
    }
    editor.view.dispatch(tr)
  } finally {
    reconciling.delete(editor)
  }
  return true
}

/**
 * 作者点了占位块：有文件的重试，没有文件的（刷新前留下的）移除。
 *
 * 重试必须先把任务标回「正在上传」再清掉失败原因：清失败原因会派发事务并触发对账，
 * 任务如果还标着「已结束」，对账就会把它当成撤销带回来的，换成「点击移除」。
 * 占位块已经不在了（撤销把它带走、或作者刚删掉）就不上传。
 */
export function retryPlaceholder<T extends UploadTaskLike>(
  editor: UploadEditor, tasks: Map<string, T>, uploadId: string | null, restart: (task: T) => void,
): 'restarted' | 'removed' | 'none' {
  const task = uploadId ? tasks.get(uploadId) : undefined
  if (!uploadId || !task) return 'none'
  if (task.file) {
    if (!findPlaceholder(editor, uploadId)) return 'none'
    task.done = false
    patchPlaceholder(editor, uploadId, { error: null, progress: 0 })
    restart(task)
    return 'restarted'
  }
  tasks.delete(uploadId)
  return removePlaceholder(editor, uploadId) ? 'removed' : 'none'
}
