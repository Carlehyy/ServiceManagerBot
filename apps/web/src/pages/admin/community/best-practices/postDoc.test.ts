import { describe, expect, it } from 'vitest'
import {
  compactPostDoc, emptyPostDoc, isCommunityMediaSrc, isSafePostHref, mediaNode, mediaRefOfSrc, postDocHasContent,
  postDocHasPendingUploads, postDocPlainText, hasExternalImage, uploadPlaceholderNode, type PostDoc,
} from './postDoc'

const ID = '3f6c1b2a-9c4e-4f5a-8b7d-2e1c0a9b8d7e'
const PNG = `/api/community/media/3f/${ID}.png`

const text = (value: string, marks?: unknown) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) })
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })
const p = (...content: unknown[]): PostDoc => ({ type: 'doc', content: [{ type: 'paragraph', content: content as never }] })
/** 用松散的字面量拼一份正文：测试数据不逐层标类型。 */
const docOf = (content: unknown[]): PostDoc => ({ type: 'doc', content }) as unknown as PostDoc

describe('编辑器正文收敛成发给后端的紧凑格式', () => {
  it('没有取值的属性不写；节点上多出来的属性（对齐、语言、宽高、自动播放）一律不带', () => {
    const out = compactPostDoc({
      type: 'doc', content: [
        { type: 'heading', attrs: { level: 2, textAlign: null }, content: [text('标题')] },
        { type: 'paragraph', attrs: { textAlign: 'center' }, content: [text('字')] },
        { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('a = 1')] },
        { type: 'image', attrs: { src: PNG, alt: null, title: null, width: 300, height: 200 } },
        { type: 'audio', attrs: { src: PNG.replace('.png', '.mp3'), autoplay: true, loop: false, controls: true } },
        { type: 'video', attrs: { src: PNG.replace('.png', '.webm'), autoplay: 'true' } },
        { type: 'orderedList', attrs: { start: 1 }, content: [{ type: 'listItem', content: [paragraph(text('一'))] }] },
        { type: 'horizontalRule', attrs: { textAlign: null } },
      ],
    })
    expect(out).toEqual({ type: 'doc', content: [
      { type: 'heading', attrs: { level: 2 }, content: [text('标题')] },
      paragraph(text('字')),
      { type: 'codeBlock', content: [text('a = 1')] },
      { type: 'image', attrs: { src: PNG } },
      { type: 'audio', attrs: { src: `/api/community/media/3f/${ID}.mp3` } },
      { type: 'video', attrs: { src: `/api/community/media/3f/${ID}.webm` } },
      { type: 'orderedList', content: [{ type: 'listItem', content: [paragraph(text('一'))] }] },
      { type: 'horizontalRule' },
    ] })
    expect(JSON.stringify(out)).not.toContain('null')
  })

  it('样式去重并按固定顺序输出；链接只留地址；代码样式与别的互斥', () => {
    const out = compactPostDoc(p(text('字', [
      { type: 'underline' }, { type: 'bold' }, { type: 'bold' }, { type: 'textStyle', attrs: { color: 'red' } },
      { type: 'link', attrs: { href: 'https://example.com', target: '_blank', rel: 'noopener', class: null, title: '标题' } }, { type: 'italic' },
    ]), text('码', [{ type: 'bold' }, { type: 'code' }]), text('坏链', [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }])))
    expect((out.content[0] as { content?: unknown }).content).toEqual([
      text('字', [{ type: 'link', attrs: { href: 'https://example.com' } }, { type: 'bold' }, { type: 'italic' }, { type: 'underline' }]),
      text('码', [{ type: 'code' }]),
      text('坏链'),
    ])
  })

  it('空字符串的文字节点丢掉；只有空白的文字节点保留（它隔开前后两段带样式的字）；没有内容的块丢掉；一份正文至少留一个空段落；结构不对的输入按空正文处理', () => {
    expect(compactPostDoc(p(text(''), text(' '), { type: 'hardBreak' }, text('留')))).toEqual(p(text(' '), { type: 'hardBreak' }, text('留')))
    // 空的引用块原样交给后端，由后端决定去留（编辑器里不会出现空的引用块）。
    expect(compactPostDoc({ type: 'doc', content: [{ type: 'blockquote' }, { type: 'paragraph' }, 42, null] })).toEqual({ type: 'doc', content: [{ type: 'blockquote' }, { type: 'paragraph' }] })
    for (const bad of [undefined, null, 'x', 7, [], { type: 'doc' }, { type: 'doc', content: 'nope' }]) expect(compactPostDoc(bad)).toEqual(emptyPostDoc())
  })

  it('上传占位只留种类、文件名与失败原因：上传编号与进度不发给后端', () => {
    const out = compactPostDoc(p(text('先写'), { type: 'uploadPlaceholder' }) as never)
    // 没有取值的属性不写：服务端会按默认值（图片、未命名）处理。
    expect(((out.content[0] as { content?: unknown[] }).content ?? [])[1]).toEqual({ type: 'uploadPlaceholder' })
    const nested = compactPostDoc({ type: 'doc', content: [{ type: 'blockquote', content: [
      uploadPlaceholderNode({ kind: 'video', name: 'a.mp4', uploadId: 'upload-3' }),
    ] }] })
    expect(nested.content[0]).toEqual({ type: 'blockquote', content: [{ type: 'uploadPlaceholder', attrs: { kind: 'video', name: 'a.mp4' } }] })
    const failed = compactPostDoc({ type: 'doc', content: [{ ...uploadPlaceholderNode({ kind: 'audio', name: 'a.mp3', uploadId: 'upload-4' }), attrs: { kind: 'audio', name: 'a.mp3', uploadId: 'upload-4', progress: null, error: '网络连接中断，请重试' } }] })
    expect(failed.content[0]).toEqual({ type: 'uploadPlaceholder', attrs: { kind: 'audio', name: 'a.mp3', error: '网络连接中断，请重试' } })
  })

  it('媒体节点与占位节点的构造', () => {
    expect(mediaNode('image', PNG)).toEqual({ type: 'image', attrs: { src: PNG } })
    expect(uploadPlaceholderNode({ kind: 'audio', name: 'a.mp3', uploadId: 'upload-1' })).toEqual({ type: 'uploadPlaceholder', attrs: { kind: 'audio', name: 'a.mp3', uploadId: 'upload-1' } })
  })
})

describe('粘贴内容里的站外图片', () => {
  it('只有站外图片才算：帖子自己的图片复制粘贴时能原样带过来，不用提醒', () => {
    expect(hasExternalImage(`<p>说明</p><div class="post-media"><img src="${PNG}" alt="配图"></div>`)).toBe(false)
    expect(hasExternalImage('<p>只有文字</p>')).toBe(false)
    expect(hasExternalImage('')).toBe(false)
    expect(hasExternalImage('<img alt="没有地址">')).toBe(false)
    expect(hasExternalImage('<img src="https://example.com/a.png">')).toBe(true)
    expect(hasExternalImage(`<p><img src='${PNG}'><img src="data:image/png;base64,AAAA"></p>`)).toBe(true)
    // 帖子里的图片地址如果不合规，同样带不进来。
    expect(hasExternalImage(`<IMG class="x" src="${PNG.replace('.png', '.exe')}" width=3>`)).toBe(true)
  })
})

describe('正文的文字提取与判断', () => {
  it('纯文本：段落与标题各占一行，换行节点是行内换行，列表与引用里的文字都取到，代码块原样', () => {
    const doc = { type: 'doc', content: [
      { type: 'heading', attrs: { level: 2 }, content: [text('标题')] },
      paragraph(text('第一行'), { type: 'hardBreak' }, text('第二行')),
      { type: 'blockquote', content: [paragraph(text('引用'))] },
      { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph(text('项一'))] }, { type: 'listItem', content: [paragraph(text('项二'))] }] },
      { type: 'codeBlock', content: [text('const a = 1\nconst b = 2')] },
      { type: 'image', attrs: { src: PNG } },
      paragraph(),
    ] } as unknown as PostDoc
    // 图片与空段落不占行。
    expect(postDocPlainText(doc)).toBe('标题\n第一行\n第二行\n引用\n项一\n项二\nconst a = 1\nconst b = 2')
  })

  it('是否有内容：一段非空白文字或一个媒体就算有；空段落、空白文字、只有上传占位不算', () => {
    expect(postDocHasContent(emptyPostDoc())).toBe(false)
    expect(postDocHasContent(p(text('  ')))).toBe(false)
    expect(postDocHasContent(p({ type: 'uploadPlaceholder', attrs: { kind: 'image', name: 'a.png' } } as never))).toBe(false)
    expect(postDocHasContent(p(text('字')))).toBe(true)
    expect(postDocHasContent({ type: 'doc', content: [{ type: 'image', attrs: { src: PNG } }] })).toBe(true)
    expect(postDocHasContent(docOf([{ type: 'bulletList', content: [{ type: 'listItem', content: [paragraph(text('项'))] }] }]))).toBe(true)
    expect(postDocHasContent({ type: 'doc', content: [{ type: 'codeBlock', content: [text('  ')] }] } as unknown as PostDoc)).toBe(false)
  })

  it('是否还有没处理完的上传：嵌在引用与列表里的占位也算', () => {
    expect(postDocHasPendingUploads(p(text('字')))).toBe(false)
    expect(postDocHasPendingUploads(p({ type: 'uploadPlaceholder', attrs: { kind: 'image', name: 'a.png' } } as never))).toBe(true)
    expect(postDocHasPendingUploads(docOf([{ type: 'blockquote', content: [{ type: 'bulletList', content: [{ type: 'listItem', content: [
      uploadPlaceholderNode({ kind: 'video', name: 'a.mp4', uploadId: 'upload-9' }),
    ] }] }] }]))).toBe(true)
  })
})

describe('链接与媒体地址', () => {
  it('链接只认不带账号信息、不含空白与控制字符的 http / https 地址', () => {
    for (const ok of ['https://example.com/a?b=1#c', 'http://example.com', 'HTTPS://EXAMPLE.COM/x']) expect(isSafePostHref(ok), ok).toBe(true)
    for (const bad of [
      'javascript:alert(1)', 'data:text/html,x', 'ftp://example.com', '//example.com', '/relative', 'mailto:a@b.c', 'https://user:pw@example.com',
      'https://example.com/a b', 'https://example.com/\u0000', 'https://exa\tmple.com', 'https://exa\nmple.com', '', 'https://', 42, null, undefined,
      `https://example.com/${'a'.repeat(2100)}`,
    ]) expect(isSafePostHref(bad), String(bad)).toBe(false)
  })

  it('媒体地址：目录必须是 ID 的前两位，扩展名决定种类', () => {
    expect(isCommunityMediaSrc(PNG)).toBe(true)
    expect(mediaRefOfSrc(PNG)).toEqual({ id: ID, kind: 'image' })
    expect(mediaRefOfSrc(`/api/community/media/3f/${ID}.m4a`)).toEqual({ id: ID, kind: 'audio' })
    expect(mediaRefOfSrc(`/api/community/media/3f/${ID}.webm`)).toEqual({ id: ID, kind: 'video' })
    for (const bad of [
      `/api/community/media/aa/${ID}.png`, `/api/community/media/3f/${ID}.exe`, `/api/community/media/3f/${ID}.svg`, `/api/community/media/3f/${ID}`,
      `https://x${PNG}`, `${PNG}?x=1`, `/api/community/media/${ID}.png`, `/api/community/media/3f3f/${ID}.png`, `/api/community/media/../${ID}.png`,
      `/api/community/media/3F/${ID}.png`, '/api/community/media/3f/not-a-uuid.png', 'data:image/png;base64,AAAA', '', null, 7,
    ]) {
      expect(isCommunityMediaSrc(bad), String(bad)).toBe(false)
      expect(mediaRefOfSrc(bad)).toBeNull()
    }
  })
})
