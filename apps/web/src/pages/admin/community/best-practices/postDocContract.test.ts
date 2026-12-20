import { describe, expect, it } from 'vitest'
import { getSchema } from '@tiptap/core'
import { Node as ProseMirrorNode } from '@tiptap/pm/model'
// 服务端的正文规范化（纯模块，不依赖 node）。前端测试的 tsconfig 没配 @smbot 别名，这里用相对路径引。
import { sanitizePostDoc, isSafePostHref as serverIsSafeHref, mediaRefOfSrc as serverMediaRef } from '../../../../../../smbot/src/admin/post-doc'
import { compactPostDoc, isCommunityMediaSrc, isSafePostHref, mediaRefOfSrc, type PostDoc } from './postDoc'
import { postEditorExtensions } from './postEditorNodes'

/**
 * 前后端正文契约：服务端是最终口径，但规范化后的正文必须还能被编辑器原样打开、继续编辑。
 * 这里在 node 环境里用编辑器真实的 schema 校验服务端的输出，两边任一方改了口径都会在这里断掉。
 */
const schema = getSchema(postEditorExtensions())
const nodeNames = Object.keys(schema.nodes).sort()
const markNames = Object.keys(schema.marks).sort()

const ID = '3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e'
const src = (dir: string, ext: string) => `/api/community/media/${dir}/${ID}.${ext}`
const PNG = src('3f', 'png')
const MP3 = src('3f', 'mp3')
const WEBM = src('3f', 'webm')

/** 服务端规范化后必须能被编辑器接受：否则作者保存一次，再打开就缺内容。 */
const acceptedByEditor = (value: unknown) => {
  const doc = sanitizePostDoc(value)
  expect(() => ProseMirrorNode.fromJSON(schema, doc).check()).not.toThrow()
  return doc
}

describe('编辑器 schema 与服务端正文的契约', () => {
  it('编辑器只有正文需要的节点与样式：标题只到 2、3 级，没有表格、任务列表这类后端不认的节点', () => {
    expect(nodeNames).toEqual([
      'audio', 'blockquote', 'bulletList', 'codeBlock', 'doc', 'hardBreak', 'heading', 'horizontalRule',
      'image', 'listItem', 'orderedList', 'paragraph', 'text', 'uploadPlaceholder', 'video',
    ])
    expect(markNames).toEqual(['bold', 'code', 'italic', 'link', 'strike', 'underline'])
    // 1 级留给帖子标题：命令只接受 2、3 级，不带级别的标题按 2 级算。
    const heading = postEditorExtensions().find(extension => extension.name === 'heading')
    expect(heading?.options.levels).toEqual([2, 3])
    expect(schema.nodes.heading?.spec.attrs?.level?.default).toBe(2)
  })

  it('各种残缺、畸形、夹带私货的正文经服务端规范化后都能被编辑器打开', () => {
    acceptedByEditor(undefined)
    acceptedByEditor('不是对象')
    acceptedByEditor({ type: 'doc' })
    acceptedByEditor({ type: 'doc', content: [] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'doc', content: [{ type: 'paragraph' }] }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'listItem' }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'blockquote' }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'codeBlock', content: [{ type: 'hardBreak' }] }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '格' }] }] }] }] }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'paragraph', attrs: { align: 'center' }, content: [{ type: 'text', text: '字', marks: [{ type: 'textStyle', attrs: { color: '#ff0000' } }, { type: 'link', attrs: { href: 'javascript:alert(1)' } }, { type: 'bold', attrs: { x: 1 } }, { type: 'bold' }] }] }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'heading', attrs: { level: 6 }, content: [{ type: 'text', text: '六' }] }, { type: 'heading', attrs: { level: 'x' }, content: [{ type: 'text', text: '坏' }] }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'orderedList', attrs: { start: -5 }, content: [{ type: 'listItem', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'text', text: '没有段落包着' }] }] }] }] }] })
    acceptedByEditor({ type: 'doc', content: [
      { type: 'image', attrs: { src: PNG, width: 999, height: 1, title: 't', alt: '图', loading: 'lazy' } },
      { type: 'image', attrs: { src: 'https://evil.example/x.png' } },
      { type: 'image', attrs: { src: src('aa', 'png') } },
      { type: 'image', attrs: { src: src('3f', 'exe') } },
      { type: 'audio', attrs: { src: MP3, autoplay: true, loop: true, controlslist: 'nodownload', crossorigin: 'anonymous' } },
      { type: 'audio', attrs: { src: PNG } },
      { type: 'video', attrs: { src: WEBM, autoplay: true } },
      { type: 'video', attrs: { src: src('3f', 'mov') } },
    ] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '制表\t回车\r换行\n零宽​字符' }] }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'uploadPlaceholder', attrs: { kind: 'video', name: 'a.mp4', uploadId: 'u1', progress: 40, error: null } }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'uploadPlaceholder' }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: '1', label: '@某人' } }, { type: 'emoji', attrs: { shortName: ':)' } }] }] })
    acceptedByEditor({ type: 'doc', content: [{ type: 'horizontalRule', attrs: { color: 'red' } }, { type: 'horizontalRule' }] })
    acceptedByEditor({ type: 'paragraph', content: [{ type: 'text', text: '根不是 doc' }] })
    acceptedByEditor({ type: 'doc', content: [null, 42, { type: 3 }, { type: 'paragraph', content: '不是数组' }] })
  })

  it('代码样式与其它样式混在一起时只留代码样式（编辑器里代码样式与别的互斥，混着存下来编辑器就打不开）', () => {
    const doc = acceptedByEditor({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: '混着', marks: [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://example.com' } }, { type: 'code' }, { type: 'underline' }] },
    ] }] })
    expect(doc.content).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: '混着', marks: [{ type: 'code' }] }] }])
    expect(compactPostDoc({ type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: '混着', marks: [{ type: 'bold' }, { type: 'link', attrs: { href: 'https://example.com' } }, { type: 'code' }] },
    ] }] })).toEqual(doc)
  })

  it('服务端只保留媒体地址、丢掉别的属性之后，图片、音频、视频节点仍然合法', () => {
    const doc = acceptedByEditor({ type: 'doc', content: [
      { type: 'image', attrs: { src: PNG, alt: '配图', width: 300 } },
      { type: 'audio', attrs: { src: MP3, autoplay: true } },
      { type: 'video', attrs: { src: WEBM } },
    ] })
    expect(doc.content).toEqual([
      { type: 'image', attrs: { src: PNG, alt: '配图' } },
      { type: 'audio', attrs: { src: MP3 } },
      { type: 'video', attrs: { src: WEBM } },
    ])
  })

  it('上传占位在工作副本里原样保留（刷新后还能看到并删掉），不会被服务端改成别的节点', () => {
    const doc = acceptedByEditor({ type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: '先写文字' }] },
      { type: 'uploadPlaceholder', attrs: { kind: 'audio', name: '录音.m4a', error: '网络连接中断，请重试' } },
    ] })
    expect(doc.content[1]).toEqual({ type: 'uploadPlaceholder', attrs: { kind: 'audio', name: '录音.m4a', error: '网络连接中断，请重试' } })
  })
})

/** 编辑器 getJSON() 的形态：节点带着全部默认属性，样式带着全部属性。 */
const editorJson = (): Record<string, unknown> => ({
  type: 'doc',
  content: [
    { type: 'heading', attrs: { level: 2, textAlign: null }, content: [{ type: 'text', text: '背景' }] },
    { type: 'paragraph', attrs: { textAlign: null }, content: [
      { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
      { type: 'text', text: '链接', marks: [{ type: 'link', attrs: { href: 'https://example.com/a?b=1', target: '_blank', rel: 'noopener noreferrer nofollow', class: null, title: '标题' } }, { type: 'italic', attrs: {} }] },
      { type: 'hardBreak', attrs: { HTMLAttributes: {} } },
      { type: 'text', text: '删除线下划线', marks: [{ type: 'strike', attrs: {} }, { type: 'underline', attrs: {} }] },
      { type: 'text', text: '行内代码', marks: [{ type: 'code', attrs: {} }] },
      { type: 'text', text: '' },
    ] },
    { type: 'blockquote', attrs: { textAlign: null }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '引用' }] }] },
    { type: 'bulletList', attrs: { textAlign: null }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '项' }] }] }] },
    { type: 'orderedList', attrs: { start: 3, textAlign: null }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '第三项' }] }] }] },
    { type: 'orderedList', attrs: { start: 1 }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '从一开始' }] }] }] },
    { type: 'codeBlock', attrs: { language: null, textAlign: null }, content: [{ type: 'text', text: 'const a = 1\nconst b = 2' }] },
    { type: 'horizontalRule', attrs: { textAlign: null } },
    { type: 'image', attrs: { src: PNG, alt: null, title: null, width: null, height: null } },
    { type: 'audio', attrs: { src: MP3, controls: true, autoplay: false, loop: false, muted: false, preload: 'metadata' } },
    { type: 'video', attrs: { src: WEBM } },
    { type: 'paragraph', attrs: { textAlign: null } },
  ],
})

const asPostDoc = (value: unknown) => value as PostDoc

describe('编辑器产出与服务端规范化的一致性', () => {
  it('编辑器产出的完整属性先收敛成紧凑格式：没有取值的属性不写，样式只留链接地址', () => {
    const compact = compactPostDoc(editorJson())
    expect(compact.content[0]).toEqual({ type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '背景' }] })
    expect(compact.content[1]).toMatchObject({
      content: [
        { type: 'text', text: '加粗', marks: [{ type: 'bold' }] },
        { type: 'text', text: '链接', marks: [{ type: 'link', attrs: { href: 'https://example.com/a?b=1' } }, { type: 'italic' }] },
        { type: 'hardBreak' },
        { type: 'text', text: '删除线下划线', marks: [{ type: 'strike' }, { type: 'underline' }] },
        { type: 'text', text: '行内代码', marks: [{ type: 'code' }] },
      ],
    })
    expect(compact.content[4]).toEqual({ type: 'orderedList', attrs: { start: 3 }, content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '第三项' }] }] }] })
    expect(compact.content[5]).toEqual({ type: 'orderedList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '从一开始' }] }] }] })
    expect(compact.content[11]).toEqual({ type: 'paragraph' })
    expect(JSON.stringify(compact)).not.toContain('null')
  })

  it('作者正常写出来的每一种内容，保存时服务端一个字都不改：保存后刷新，正文与编辑器里看到的完全一致', () => {
    const sent = asPostDoc(compactPostDoc(editorJson()))
    const stored = sanitizePostDoc(sent)
    expect(stored).toEqual(sent)
    expect(sanitizePostDoc(stored)).toEqual(stored)
    // 存下来的这一份还能原样回到编辑器。
    expect(() => ProseMirrorNode.fromJSON(schema, stored).check()).not.toThrow()
    expect(compactPostDoc(stored)).toEqual(sent)
  })

  it('两份实现对链接与媒体地址的判断逐条一致', () => {
    const hrefs = [
      'https://example.com/a?b=1#c', 'http://example.com', 'HTTPS://EXAMPLE.COM', 'https://user:pw@example.com', 'https://example.com/a b',
      'javascript:alert(1)', 'data:text/html,x', 'ftp://example.com', '//example.com', '/api/community/media/3f/x.png', 'mailto:a@b.c',
      'https://example.com/\u0000', 'https://exa\u200bmple.com', '', 42, null, undefined, `https://example.com/${'a'.repeat(2100)}`,
    ]
    for (const href of hrefs) expect(isSafePostHref(href), String(href)).toBe(serverIsSafeHref(href))

    const srcs = [PNG, MP3, WEBM, src('aa', 'png'), src('3f', 'exe'), src('3F', 'png'), src('3f', 'PNG'), 'https://x/y.png', `/api/community/media/3f/${ID}`,
      `${PNG}?x=1`, `/api/community/media/${ID}.png`, `/api/community/media/3f3f/${ID}.png`, `/api/community/media/../${ID}.png`, `/api/community/media/3f/${ID.toUpperCase()}.png`,
      'data:image/png;base64,AAAA', '', null, 7]
    for (const value of srcs) {
      const server = serverMediaRef(value)
      expect(isCommunityMediaSrc(value), String(value)).toBe(server !== null)
      expect(mediaRefOfSrc(value as string), String(value)).toEqual(server)
    }
    expect(mediaRefOfSrc(WEBM)).toEqual({ id: ID, kind: 'video' })
  })
})
