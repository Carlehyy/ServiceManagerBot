import { describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { emptyPostDoc, type PostDoc } from './postDoc'
import type { PostDetailView } from './postsApi'
import { contentKey, PostSaveFlow, postPublishProblem, type SaveResult } from './postSaveFlow'

const ID = '3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e'
const text = (value: string): PostDoc => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: value }] }] })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const detailOf = (id: string, revision: number, title = ''): PostDetailView => ({
  id, title, status: 'draft', hasUnpublishedChanges: false, author: { displayName: '' }, summary: '',
  mediaCounts: { image: 0, audio: 0, video: 0 }, createdAt: '', updatedAt: '', publishedAt: null,
  doc: emptyPostDoc(), revision, draft: { title, doc: emptyPostDoc(), revision },
})

function setup(init: { id: string | null, key?: string, revision?: number } = { id: null }) {
  const current = { title: '', doc: emptyPostDoc() as PostDoc }
  const create = vi.fn<(input: { title: string, doc: PostDoc }) => Promise<PostDetailView>>()
  const save = vi.fn<(id: string, input: { title: string, doc: PostDoc, revision: number }) => Promise<PostDetailView>>()
  const onResult = vi.fn<(result: SaveResult) => void>()
  const created: string[] = []
  const flow = new PostSaveFlow(
    { read: () => current, create, save, onResult, onCreated: id => { created.push(id) } },
    { id: init.id, key: init.key ?? contentKey('', emptyPostDoc()), revision: init.revision ?? 0 },
  )
  return { flow, current, create, save, onResult, created }
}

const kinds = (mock: { mock: { calls: Array<[SaveResult]> } }) => mock.mock.calls.map(([result]) => result.kind)

describe('帖子保存流程', () => {
  it('内容没有变化时不发任何请求，也不报告状态', async () => {
    const { flow, create, save, onResult } = setup()
    await flow.run()
    expect(create).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    expect(onResult).not.toHaveBeenCalled()
    expect(flow.dirty()).toBe(false)
  })

  it('新帖子只有空白标题、空正文时不建草稿，不留下空帖子', async () => {
    const { flow, current, create } = setup()
    current.title = '   '
    current.doc = { type: 'doc', content: [{ type: 'paragraph' }, { type: 'paragraph', content: [{ type: 'text', text: '  ' }] }] }
    await flow.run()
    expect(create).not.toHaveBeenCalled()
    expect(flow.postId).toBeNull()
  })

  it('新帖子有了标题就建草稿：标题去掉首尾空白，建好后记下 ID 与版本号，之后的修改都是保存', async () => {
    const { flow, current, create, save, created, onResult } = setup()
    create.mockResolvedValue(detailOf(ID, 1))
    save.mockResolvedValue(detailOf(ID, 2))
    current.title = '  我的做法  '
    await flow.run()
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0]?.[0]).toEqual({ title: '我的做法', doc: emptyPostDoc() })
    expect(created).toEqual([ID])
    expect(flow.postId).toBe(ID)
    expect(kinds(onResult)).toEqual(['saving', 'saved'])
    expect(flow.lastOutcome).toBe('saved')
    expect(flow.dirty()).toBe(false)

    // 只改标题大小写之外的首尾空白不算改动。
    current.title = '我的做法 '
    await flow.run()
    expect(save).not.toHaveBeenCalled()

    current.doc = text('正文')
    await flow.run()
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0]).toEqual([ID, { title: '我的做法', doc: text('正文'), revision: 1 }])
    expect(flow.currentRevision).toBe(2)
  })

  it('只有标题没有正文也可以先存草稿；只有媒体（没有文字）也算有内容', async () => {
    const { flow, current, create } = setup()
    create.mockResolvedValue(detailOf(ID, 1))
    current.doc = { type: 'doc', content: [{ type: 'image', attrs: { src: `/api/community/media/3f/${ID}.png` } }] }
    await flow.run()
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('保存进行中内容又变了：这一次结束后自动把最新的内容再存一遍；期间再触发只登记一次重跑', async () => {
    const { flow, current, save, onResult } = setup({ id: ID, revision: 3 })
    const first = deferred<PostDetailView>()
    save.mockReturnValueOnce(first.promise).mockResolvedValue(detailOf(ID, 5))
    current.doc = text('第一次')
    const running = flow.run()
    expect(flow.busy).toBe(true)
    // 作者在第一次保存还在路上时继续写，并且离开页面触发了补存。
    current.doc = text('第二次')
    const again = flow.run()
    expect(again).toBe(running)
    current.doc = text('第三次')
    expect(flow.run()).toBe(running)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save.mock.calls[0]?.[1]).toMatchObject({ revision: 3, doc: text('第一次') })

    first.resolve(detailOf(ID, 4))
    await running
    expect(flow.busy).toBe(false)
    expect(save).toHaveBeenCalledTimes(2)
    expect(save.mock.calls[1]).toEqual([ID, { title: '', doc: text('第三次'), revision: 4 }])
    expect(kinds(onResult)).toEqual(['saving', 'saved', 'saving', 'saved'])
    expect(flow.dirty()).toBe(false)
  })

  it('版本冲突：不覆盖，停在冲突上；之后再触发（离开页面的补存）也不再发请求，直到作者重新加载', async () => {
    const { flow, current, save, onResult } = setup({ id: ID, revision: 3 })
    save.mockRejectedValue(new ApiError('这篇帖子在别处已被修改，请重新打开后再试', 409, 'revision_conflict'))
    current.doc = text('本地的新内容')
    await flow.run()
    expect(kinds(onResult)).toEqual(['saving', 'conflict'])
    expect(flow.lastOutcome).toBe('conflict')
    expect(flow.dirty()).toBe(true)

    await flow.run()
    expect(save).toHaveBeenCalledTimes(1)

    // 重新加载：以服务端的版本号与内容为准，本地内容与服务端一致后不再保存。
    flow.reset({ key: contentKey('', text('服务端的内容')), revision: 7 })
    current.doc = text('服务端的内容')
    expect(flow.dirty()).toBe(false)
    expect(flow.lastOutcome).toBe('saved')
    current.doc = text('重新加载之后又写的')
    save.mockResolvedValue(detailOf(ID, 8))
    await flow.run()
    expect(save.mock.calls[1]).toEqual([ID, { title: '', doc: text('重新加载之后又写的'), revision: 7 }])
  })

  it('帖子在别处被删除（404）：报告已删除并停手，之后的保存不再发请求', async () => {
    const { flow, current, save, onResult } = setup({ id: ID, revision: 1 })
    save.mockRejectedValue(new ApiError('帖子不存在', 404, 'not_found'))
    current.doc = text('内容')
    await flow.run()
    expect(kinds(onResult)).toEqual(['saving', 'deleted'])
    expect(flow.lastOutcome).toBe('deleted')
    current.doc = text('再改')
    await flow.run()
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('保存失败：报告原因并停下，不自动反复重试；作者再改动或点重试时接着存，版本号不变', async () => {
    const { flow, current, save, onResult } = setup({ id: ID, revision: 2 })
    save.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue(detailOf(ID, 3))
    current.doc = text('内容')
    await flow.run()
    expect(kinds(onResult)).toEqual(['saving', 'error'])
    expect((onResult.mock.calls[1]?.[0] as SaveResult)).toMatchObject({ kind: 'error', message: '网络连接失败，请检查网络后重试' })
    expect(flow.lastOutcome).toBe('error')
    expect(flow.dirty()).toBe(true)

    await flow.run()
    expect(save).toHaveBeenCalledTimes(2)
    expect(save.mock.calls[1]?.[1]).toMatchObject({ revision: 2 })
    expect(flow.lastOutcome).toBe('saved')
  })

  it('接口给的失败原因原样交给作者；发布、下线之后只更新版本号', async () => {
    const { flow, current, save, onResult } = setup({ id: ID, revision: 2 })
    save.mockRejectedValue(new ApiError('操作过于频繁，请稍后再试', 429, 'rate_limited'))
    current.doc = text('内容')
    await flow.run()
    expect(onResult.mock.calls[1]?.[0]).toMatchObject({ kind: 'error', message: '操作过于频繁，请稍后再试' })

    flow.adopt({ revision: 9 })
    expect(flow.currentRevision).toBe(9)
  })
})

describe('发布前的本地检查', () => {
  const media = (type: string, ext: string): PostDoc => ({ type: 'doc', content: [{ type, attrs: { src: `/api/community/media/3f/${ID}.${ext}` } }] as never })

  it('按顺序指出差什么：先标题，再正文，再没传完的文件', () => {
    expect(postPublishProblem('', emptyPostDoc())).toBe('title')
    expect(postPublishProblem('  ', text('有正文'))).toBe('title')
    expect(postPublishProblem('标题', emptyPostDoc())).toBe('empty')
    expect(postPublishProblem('标题', { type: 'doc', content: [{ type: 'paragraph' }] })).toBe('empty')
    expect(postPublishProblem('标题', {
      type: 'doc', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: ' ' }] }] }] }],
    })).toBe('empty')
    // 只有上传占位不算内容；有内容但还带着占位则提示等上传。
    expect(postPublishProblem('标题', { type: 'doc', content: [{ type: 'uploadPlaceholder', attrs: { kind: 'image', name: 'a.png' } }] })).toBe('empty')
    expect(postPublishProblem('标题', { type: 'doc', content: [
      ...text('正文').content, { type: 'uploadPlaceholder', attrs: { kind: 'video', name: 'a.mp4', error: '网络连接中断，请重试' } },
    ] })).toBe('uploading')
    expect(postPublishProblem('标题', text('正文'))).toBeNull()
    expect(postPublishProblem('标题', media('image', 'png'))).toBeNull()
    expect(postPublishProblem('标题', media('audio', 'mp3'))).toBeNull()
  })
})

it('只添加或移除附件也会保存，正在保存时再改封面沿用最新版本', async () => {
  const {current,create,save,flow}=setup()
  const extras={ topic:'其他', summary:'', weekly:false, cover:null, attachments:[{id:ID,name:'清单.csv',size:18}] }
  Object.assign(current,{extras})
  const wait=deferred<PostDetailView>()
  create.mockReturnValueOnce(wait.promise)
  save.mockResolvedValueOnce(detailOf(ID,2))
  const first=flow.run()
  expect(create).toHaveBeenCalledWith(expect.objectContaining({extras}))
  const updated={...extras,attachments:[],cover:0}
  Object.assign(current,{extras:updated})
  void flow.run()
  wait.resolve(detailOf(ID,1))
  await first
  expect(save).toHaveBeenCalledWith(ID,expect.objectContaining({extras:updated,revision:1}))
  expect(flow.dirty()).toBe(false)
})
