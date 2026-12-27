import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { editDraft, readDrafts, reconcileDrafts, saveDrafts } from './assistantDrafts'

describe('超级助理文字草稿', () => {
  const space = { rooms: [{ id: 'a', messages: [] }, { id: 'b', messages: [] }] }
  const text = '  第一行\n第二行 🐾  '
  const turn = { id: 'request', stopping: false }
  const reply = { role: 'assistant', requestId: turn.id }
  beforeEach(() => {
    const data = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
    })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('刷新时保留空白与换行，按账号、会话和未发送的新对话隔离，清空只影响当前项', () => {
    const a = editDraft(readDrafts('member'), 'a', text)
    const b = editDraft(a, 'b', '明天')
    saveDrafts('member', editDraft(b, undefined, '新话题'), undefined)
    const restored = readDrafts('member')
    expect(restored.resumeNew).toBe(true)
    expect(restored.texts.get('a')).toBe(text)
    expect(readDrafts('other').texts.size).toBe(0)
    saveDrafts('member', editDraft(restored, 'a', ''), 'a')
    expect(readDrafts('member').resumeNew).toBe(false)
    expect(readDrafts('member').texts).toEqual(new Map([['b', '明天'], ['new', '新话题']]))
  })

  it('刷新后按请求编号确认成功，删除已失效会话的草稿，保留其他会话', () => {
    const drafts = { texts: new Map([['a', text], ['b', '保留'], ['deleted', '旧'], ['new', '新']]), pending: { ...turn, room: 'a' } }
    saveDrafts('member', drafts, 'a')
    const done = { rooms: [space.rooms[1], { id: 'a', messages: [{ ...reply, calls: [] }] }] }
    const result = reconcileDrafts(readDrafts('member'), done)
    expect(result.texts).toEqual(new Map([['b', '保留'], ['new', '新']]))
    expect(result.pending).toBeUndefined()
  })

  it('首轮发送失败且已生成历史记录，草稿转入对应会话，未保存时保留在新对话', () => {
    const drafts = { texts: new Map([['new', text]]), pending: turn }
    expect(reconcileDrafts(drafts, space).texts.get('new')).toBe(text)
    const failed = { rooms: [{ id: 'created', messages: [reply] }] }
    const result = reconcileDrafts(drafts, failed)
    expect(result.texts).toEqual(new Map([['created', text]]))
    expect(result.sentRoom).toBe('created')
    expect(reconcileDrafts({ ...drafts, pending: { ...turn, stopping: true } }, failed).texts.size).toBe(0)
  })

  it('运行中不清空，旧请求或其他会话的结果不能清掉新输入', () => {
    const drafts = { texts: new Map([['a', text]]), pending: { ...turn, room: 'a' } }
    const running = reconcileDrafts(drafts, { ...space, run: { id: turn.id } })
    expect(running.pending).toEqual(drafts.pending)
    const answered = { id: 'b', messages: [{ ...reply, calls: [] }] }
    expect(reconcileDrafts(running, { rooms: [space.rooms[0], answered] }).texts.get('a')).toBe(text)
    const edited = editDraft(running, 'a', '新的想法')
    expect(reconcileDrafts(edited, { rooms: [{ ...answered, id: 'a' }] }).texts.get('a')).toBe('新的想法')
  })

  it('分页快照不清除未加载会话的草稿，超过 40 条后仍可重开', () => {
    const texts = new Map(Array.from({ length: 55 }, (_, i) => [String(i), '草稿' + i] as const))
    saveDrafts('member', { texts }, '54')
    expect(reconcileDrafts(readDrafts('member'), { ...space, roomCount: 57 }).texts).toEqual(texts)
  })

  it('存储损坏或被浏览器禁用时仍能编辑和切换', () => {
    vi.stubGlobal('sessionStorage', { getItem: () => '{' })
    const edited = editDraft(readDrafts('member'), 'a', text)
    saveDrafts('member', edited, 'a')
    expect(reconcileDrafts(edited, space).texts.get('a')).toBe(text)
  })
})
