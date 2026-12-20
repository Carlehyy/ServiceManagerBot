/**
 * 优秀实践正文（Tiptap / ProseMirror JSON）校验与文本提取：规范化契约、不丢字、白名单、规模上限。
 *
 * 这里锁定的是「后端只收 JSON、输出恒为合法紧凑结构」的契约：
 * - 允许的节点与样式原样保留（去掉没有取值的属性），未知的丢弃，未知节点里包着的文字按原位置保留；
 * - 媒体地址只认平台内媒体接口且扩展名与节点类型相符，链接只认 http / https；
 * - 节点数、嵌套深度、文字总量任何一项超出都整体拒绝；
 * - 规范化是幂等的：同一份内容规范化两次结果相同。
 */
import { describe, expect, it } from "vitest"
import {
  POST_DOC_MAX_DEPTH,
  POST_DOC_MAX_NODES,
  POST_DOC_MAX_TEXT,
  POST_SUMMARY_MAX,
  POST_TITLE_MAX,
  PostDocError,
  checkPostTitle,
  isSafePostHref,
  mediaRefOfSrc,
  postDocHasContent,
  postDocHasPendingUploads,
  postDocMediaCounts,
  postDocMediaRefs,
  postDocPlainText,
  postDocSearchText,
  postDocSummary,
  sanitizePostDoc,
  type PostDoc,
} from "../src/admin/post-doc.js"

const MEDIA_ID = "0b7d3e2a-9c4b-4f6a-8d5e-1f2e3d4c5b6a"
const media = (ext: string, id = MEDIA_ID) => `/api/community/media/${id.slice(0, 2)}/${id}.${ext}`

const text = (value: string, marks?: unknown[]) => ({ type: "text", text: value, ...(marks ? { marks } : {}) })
/** 空段落不写 content 键，与规范化输出的紧凑写法一致。 */
const paragraph = (...content: unknown[]) => (content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" })
const doc = (...content: unknown[]): PostDoc => ({ type: "doc", content: content as PostDoc["content"] })
const tooLarge = (input: unknown) => {
  try {
    sanitizePostDoc(input)
    return "没有拒绝"
  } catch (error) {
    return error instanceof PostDocError ? error.code : `其它错误：${String(error)}`
  }
}

describe("正文规范化：白名单与紧凑输出", () => {
  it("编辑器产出的完整属性（含空值）被收敛成紧凑结构：没有取值的属性不写", () => {
    const editor = {
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "标题", marks: [{ type: "bold" }] }] },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "链接", marks: [{ type: "link", attrs: { href: "https://example.com/a", target: null, rel: "noopener noreferrer nofollow", class: null, title: null } }] },
            { type: "hardBreak" },
            { type: "text", text: "行内", marks: [{ type: "code" }] },
          ],
        },
        { type: "orderedList", attrs: { start: 1 }, content: [{ type: "listItem", content: [{ type: "paragraph", content: [text("项")] }] }] },
        { type: "image", attrs: { src: media("png"), alt: null, title: null, width: null, height: null } },
        { type: "audio", attrs: { src: media("mp3"), controls: true, autoplay: false, loop: false, muted: false, preload: "metadata" } },
        { type: "horizontalRule" },
        { type: "codeBlock", attrs: { language: null }, content: [text("const a = 1")] },
        { type: "blockquote", content: [{ type: "paragraph", content: [text("引用")] }] },
        { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [text("项目")] }] }] },
      ],
    }
    expect(sanitizePostDoc(editor)).toEqual(doc(
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "标题", marks: [{ type: "bold" }] }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "链接", marks: [{ type: "link", attrs: { href: "https://example.com/a" } }] },
          { type: "hardBreak" },
          { type: "text", text: "行内", marks: [{ type: "code" }] },
        ],
      },
      { type: "orderedList", content: [{ type: "listItem", content: [paragraph(text("项"))] }] },
      { type: "image", attrs: { src: media("png") } },
      { type: "audio", attrs: { src: media("mp3") } },
      { type: "horizontalRule" },
      { type: "codeBlock", content: [{ type: "text", text: "const a = 1" }] },
      { type: "blockquote", content: [paragraph(text("引用"))] },
      { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("项目"))] }] },
    ))
  })

  it("规范化是幂等的：规范化后的内容再规范化一次结果不变", () => {
    const once = sanitizePostDoc({
      type: "doc",
      content: [
        paragraph(text("段落")),
        { type: "callout", content: [paragraph(text("未知节点里的文字"))] },
        { type: "listItem", content: [paragraph(text("放错位置的列表项"))] },
        { type: "image", attrs: { src: "https://evil.example/track.png" } },
        { type: "uploadPlaceholder", attrs: { kind: "image", name: "a.png", progress: 45, uploadId: "x" } },
      ],
    })
    expect(sanitizePostDoc(once)).toEqual(once)
  })

  it("非对象输入与非数组 content 按空文档处理：输出至少一个段落", () => {
    for (const input of [null, undefined, "text", 42, [], {}, { type: "doc" }, { type: "doc", content: "x" }, { type: "doc", content: [null, 1, "s"] }]) {
      expect(sanitizePostDoc(input)).toEqual(doc(paragraph()))
    }
  })
})

describe("正文规范化：不丢字", () => {
  it("未知节点当作透明容器：里面包着的段落按原位置保留", () => {
    const out = sanitizePostDoc(doc(paragraph(text("前")), { type: "callout", content: [paragraph(text("中"))] }, paragraph(text("后"))))
    expect(out).toEqual(doc(paragraph(text("前")), paragraph(text("中")), paragraph(text("后"))))
  })

  it("段落里混进块级节点时，深处的文字被提到段落里", () => {
    const out = sanitizePostDoc(doc(paragraph(text("甲"), { type: "listItem", content: [paragraph(text("乙"))] }, text("丙"))))
    expect(out).toEqual(doc(paragraph(text("甲"), text("乙"), text("丙"))))
  })

  it("直接落在块位置的行内内容收进一个段落", () => {
    const out = sanitizePostDoc(doc(text("散落的"), { type: "hardBreak" }, text("文字")))
    expect(out).toEqual(doc(paragraph(text("散落的"), { type: "hardBreak" }, text("文字"))))
  })

  it("嵌套在文档里的文档按透明容器处理", () => {
    const out = sanitizePostDoc(doc({ type: "doc", content: [paragraph(text("内层"))] }))
    expect(out).toEqual(doc(paragraph(text("内层"))))
  })
})

describe("正文规范化：结构合法性", () => {
  it("标题只保留 2、3 级，其余归到 2 级", () => {
    const out = sanitizePostDoc(doc(
      { type: "heading", attrs: { level: 1 }, content: [text("一")] },
      { type: "heading", attrs: { level: 3 }, content: [text("三")] },
      { type: "heading", attrs: { level: 4 }, content: [text("四")] },
      { type: "heading", content: [text("没有层级")] },
    ))
    expect(out.content.map(node => node.type === "heading" ? node.attrs.level : null)).toEqual([2, 3, 2, 2])
  })

  it("列表项首块必为段落：首块是别的块时补一个空段落，没有内容时给一个空段落", () => {
    const out = sanitizePostDoc(doc(
      { type: "bulletList", content: [
        { type: "listItem", content: [{ type: "bulletList", content: [{ type: "listItem" }] }] },
        { type: "listItem" },
      ] },
    ))
    expect(out).toEqual(doc({ type: "bulletList", content: [
      { type: "listItem", content: [paragraph(), { type: "bulletList", content: [{ type: "listItem", content: [paragraph()] }] }] },
      { type: "listItem", content: [paragraph()] },
    ] }))
  })

  it("直接落在列表里的块各自包成列表项；空列表与空引用丢弃", () => {
    const out = sanitizePostDoc(doc(
      { type: "bulletList", content: [paragraph(text("直接落进来的段落"))] },
      { type: "orderedList" },
      { type: "blockquote", content: [] },
    ))
    expect(out).toEqual(doc({ type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("直接落进来的段落"))] }] }))
  })

  it("有序列表的起始序号只在不是 1 的合法整数时保留", () => {
    const out = sanitizePostDoc(doc(
      { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem" }] },
      { type: "orderedList", attrs: { start: 1 }, content: [{ type: "listItem" }] },
      { type: "orderedList", attrs: { start: "5" }, content: [{ type: "listItem" }] },
      { type: "orderedList", attrs: { start: -2 }, content: [{ type: "listItem" }] },
      { type: "orderedList", attrs: { start: 0 }, content: [{ type: "listItem" }] },
    ))
    expect(out.content.map(node => node.type === "orderedList" ? node.attrs : null)).toEqual([{ start: 3 }, undefined, undefined, undefined, { start: 0 }])
  })

  it("代码块里只留纯文字：样式去掉，换行节点写成文字里的换行", () => {
    const out = sanitizePostDoc(doc({ type: "codeBlock", content: [text("a", [{ type: "bold" }]), { type: "hardBreak" }, text("b")] }))
    expect(out).toEqual(doc({ type: "codeBlock", content: [{ type: "text", text: "a" }, { type: "text", text: "\n" }, { type: "text", text: "b" }] }))
  })

  it("文字里的控制字符被去掉，换行与制表符保留", () => {
    const out = sanitizePostDoc(doc(paragraph(text("a\u0000b\u0007c\rd\te\nf"))))
    expect(out).toEqual(doc(paragraph(text("abcd\te\nf"))))
  })
})

describe("正文规范化：媒体与链接", () => {
  it("媒体地址只认平台内媒体接口，扩展名必须与节点类型相符", () => {
    const out = sanitizePostDoc(doc(
      { type: "image", attrs: { src: media("png") } },
      { type: "image", attrs: { src: media("mp3") } },
      { type: "video", attrs: { src: media("mp4") } },
      { type: "video", attrs: { src: media("webm") } },
      { type: "audio", attrs: { src: media("m4a") } },
      { type: "image", attrs: { src: "https://evil.example/a.png" } },
      { type: "image", attrs: { src: `data:image/png;base64,AAAA` } },
      { type: "image", attrs: { src: media("png", "ffffffff-9c4b-4f6a-8d5e-1f2e3d4c5b6a").replace("/ff/", "/ab/") } },
      { type: "image", attrs: { src: `/api/community/media/0b/${MEDIA_ID}.exe` } },
      { type: "image", attrs: { src: `/api/community/media/0b/${MEDIA_ID.toUpperCase()}.png` } },
      { type: "image", attrs: { src: `/api/community/feedback/0b/${MEDIA_ID}.png` } },
      { type: "image" },
      { type: "video", attrs: { src: `//evil.example/${MEDIA_ID}.mp4` } },
    ))
    expect(out).toEqual(doc(
      { type: "image", attrs: { src: media("png") } },
      { type: "video", attrs: { src: media("mp4") } },
      { type: "video", attrs: { src: media("webm") } },
      { type: "audio", attrs: { src: media("m4a") } },
    ))
  })

  it("图片的替代文字去控制字符并限长，空的不写", () => {
    const out = sanitizePostDoc(doc(
      { type: "image", attrs: { src: media("png"), alt: "架\u0000构图" } },
      { type: "image", attrs: { src: media("png", "ffffffff-9c4b-4f6a-8d5e-1f2e3d4c5b6b"), alt: "字".repeat(600) } },
      { type: "image", attrs: { src: media("png", "ffffffff-9c4b-4f6a-8d5e-1f2e3d4c5b6c"), alt: "" } },
      { type: "audio", attrs: { src: media("mp3"), alt: "音频没有替代文字" } },
    ))
    const images = out.content
    expect(images[0]).toEqual({ type: "image", attrs: { src: media("png"), alt: "架构图" } })
    expect(images[1]).toMatchObject({ type: "image", attrs: { alt: "字".repeat(500) } })
    expect(images[2]).toEqual({ type: "image", attrs: { src: media("png", "ffffffff-9c4b-4f6a-8d5e-1f2e3d4c5b6c") } })
    expect(images[3]).toEqual({ type: "audio", attrs: { src: media("mp3") } })
  })

  it("上传占位只留种类、文件名与错误说明；种类不合法的丢弃", () => {
    const out = sanitizePostDoc(doc(
      { type: "uploadPlaceholder", attrs: { kind: "video", name: "录屏\u0001.mp4", progress: 45, uploadId: "u1", error: null } },
      { type: "uploadPlaceholder", attrs: { kind: "image", name: "x".repeat(300), error: "网络\u0002中断" } },
      { type: "uploadPlaceholder", attrs: { kind: "exe", name: "a.exe" } },
      { type: "uploadPlaceholder", attrs: { kind: "audio" } },
    ))
    expect(out).toEqual(doc(
      { type: "uploadPlaceholder", attrs: { kind: "video", name: "录屏.mp4" } },
      { type: "uploadPlaceholder", attrs: { kind: "image", name: "x".repeat(200), error: "网络中断" } },
      { type: "uploadPlaceholder", attrs: { kind: "audio", name: "" } },
    ))
  })

  it("链接只认 http / https：脚本协议、data、其它协议、带账号信息、带空白与过长的地址都被去掉", () => {
    const unsafe = [
      "javascript:alert(1)", "JAVASCRIPT:alert(1)", " javascript:alert(1)", "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)", "file:///C:/Windows", "ftp://example.com/a", "//example.com/a", "/relative/path",
      "https://user:pass@example.com/", "https://example.com/a b", "https://example.com/\n", "httpx://example.com",
      `https://example.com/${"a".repeat(2000)}`, 42, null, "",
    ]
    for (const href of unsafe) expect(isSafePostHref(href), String(href)).toBe(false)
    for (const href of ["https://example.com/a?b=1#c", "http://10.0.0.1:3111/community", "https://例子.中国/路径"]) {
      expect(isSafePostHref(href), href).toBe(true)
    }
    const out = sanitizePostDoc(doc(paragraph(text("安全", [{ type: "link", attrs: { href: "https://example.com" } }]), text("危险", [{ type: "link", attrs: { href: "javascript:alert(1)" } }]))))
    expect(out).toEqual(doc(paragraph(text("安全", [{ type: "link", attrs: { href: "https://example.com" } }]), text("危险"))))
  })

  it("样式去重并按固定顺序输出；未知样式丢弃", () => {
    const out = sanitizePostDoc(doc(paragraph(text("字", [
      { type: "underline" }, { type: "bold" }, { type: "bold" }, { type: "highlight" }, { type: "link", attrs: { href: "https://example.com" } }, { type: "italic" },
    ]))))
    expect(out).toEqual(doc(paragraph(text("字", [{ type: "link", attrs: { href: "https://example.com" } }, { type: "bold" }, { type: "italic" }, { type: "underline" }]))))
  })

  it("代码样式与其它样式互斥：混在一起时只留代码样式（编辑器打不开代码加粗并存的文字）", () => {
    const out = sanitizePostDoc(doc(paragraph(
      text("一", [{ type: "bold" }, { type: "link", attrs: { href: "https://example.com" } }, { type: "code" }, { type: "strike" }]),
      text("二", [{ type: "italic" }, { type: "underline" }]),
    )))
    expect(out).toEqual(doc(paragraph(text("一", [{ type: "code" }]), text("二", [{ type: "italic" }, { type: "underline" }]))))
  })
})

describe("正文规范化：规模上限（整体拒绝，不截断保存）", () => {
  it("节点数超过上限被拒绝：正好到上限放行，多一个拒绝", () => {
    // 每个空段落计 1 个节点。
    expect(tooLarge(doc(...Array.from({ length: POST_DOC_MAX_NODES }, () => paragraph())))).toBe("没有拒绝")
    expect(tooLarge(doc(...Array.from({ length: POST_DOC_MAX_NODES + 1 }, () => paragraph())))).toBe("doc_too_large")
  })

  it("嵌套深度超过上限被拒绝：引用与列表每层各算一层", () => {
    const nested = (depth: number) => {
      let inner: Record<string, unknown> = paragraph(text("底"))
      for (let i = 0; i < depth; i += 1) inner = { type: "blockquote", content: [inner] }
      return doc(inner)
    }
    // 每层引用占一层，最里面那段文字再占一层。
    expect(tooLarge(nested(POST_DOC_MAX_DEPTH - 1))).toBe("没有拒绝")
    expect(tooLarge(nested(POST_DOC_MAX_DEPTH))).toBe("doc_too_large")

    const nestedList = (depth: number) => {
      let inner: Record<string, unknown> = paragraph(text("底"))
      for (let i = 0; i < depth; i += 1) inner = { type: "bulletList", content: [{ type: "listItem", content: [inner] }] }
      return doc(inner)
    }
    expect(tooLarge(nestedList(POST_DOC_MAX_DEPTH - 2))).toBe("没有拒绝")
    expect(tooLarge(nestedList(200))).toBe("doc_too_large")
  })

  it("文字总量超过上限被拒绝（中文正文会先撞到字节上限，这里用 ASCII 单独验证字数上限）", () => {
    const paragraphText = "a".repeat(1000)
    const many = (count: number) => doc(...Array.from({ length: count }, () => paragraph(text(paragraphText))))
    expect(tooLarge(many(Math.floor(POST_DOC_MAX_TEXT / 1000)))).toBe("没有拒绝")
    expect(tooLarge(many(Math.floor(POST_DOC_MAX_TEXT / 1000) + 1))).toBe("doc_too_large")
    // 中文每字 3 字节：20 万字超出 512 KiB 的字节上限，同样整体拒绝。
    expect(tooLarge(doc(...Array.from({ length: 200 }, () => paragraph(text("字".repeat(1000))))))).toBe("doc_too_large")
  })
})

describe("媒体地址与标题校验", () => {
  it("从媒体地址取回媒体 ID 与种类；分目录与 ID 对不上时取不回来", () => {
    expect(mediaRefOfSrc(media("webm"))).toEqual({ id: MEDIA_ID, kind: "video" })
    expect(mediaRefOfSrc(media("wav"))).toEqual({ id: MEDIA_ID, kind: "audio" })
    expect(mediaRefOfSrc(media("gif"))).toEqual({ id: MEDIA_ID, kind: "image" })
    expect(mediaRefOfSrc(media("png").replace("/0b/", "/0c/"))).toBeNull()
    expect(mediaRefOfSrc(media("html"))).toBeNull()
    expect(mediaRefOfSrc(undefined)).toBeNull()
  })

  it("标题去首尾空白、限 100 个码点、不能含换行与控制字符；草稿允许空标题", () => {
    expect(checkPostTitle("  月度复盘  ")).toEqual({ ok: true, value: "月度复盘" })
    expect(checkPostTitle("")).toEqual({ ok: true, value: "" })
    expect(checkPostTitle("   ")).toEqual({ ok: true, value: "" })
    expect(checkPostTitle("字".repeat(POST_TITLE_MAX))).toEqual({ ok: true, value: "字".repeat(POST_TITLE_MAX) })
    expect(checkPostTitle("字".repeat(POST_TITLE_MAX + 1))).toMatchObject({ ok: false, code: "invalid_title" })
    expect(checkPostTitle("第一行\n第二行")).toMatchObject({ ok: false, code: "invalid_title" })
    expect(checkPostTitle("带\u0000空字符")).toMatchObject({ ok: false, code: "invalid_title" })
    expect(checkPostTitle(42)).toMatchObject({ ok: false, code: "invalid_title" })
    // 代理对字符按码点计长：100 个表情不超限。
    expect(checkPostTitle("😀".repeat(POST_TITLE_MAX))).toEqual({ ok: true, value: "😀".repeat(POST_TITLE_MAX) })
  })
})

describe("文本提取", () => {
  const sample = doc(
    paragraph(text("第一段"), { type: "hardBreak" }, text("第二行")),
    { type: "codeBlock", content: [text("a = 1")] },
    { type: "blockquote", content: [paragraph(text("引用"))] },
    { type: "orderedList", attrs: { start: 2 }, content: [
      { type: "listItem", content: [paragraph(text("项一"))] },
      { type: "listItem", content: [paragraph(text("  项二  ")), { type: "bulletList", content: [{ type: "listItem", content: [paragraph(text("子项"))] }] }] },
    ] },
    { type: "image", attrs: { src: media("png") } },
    { type: "horizontalRule" },
    { type: "uploadPlaceholder", attrs: { kind: "video", name: "a.mp4" } },
    paragraph(),
  )

  it("纯文本：块之间换行，媒体、分隔线、上传占位与空段落不产生空行", () => {
    expect(postDocPlainText(sample)).toBe("第一段\n第二行\na = 1\n引用\n项一\n  项二  \n子项")
  })

  it("摘要把连续空白折成一个空格，超过 120 个码点以省略号收尾", () => {
    expect(postDocSummary(sample)).toBe("第一段 第二行 a = 1 引用 项一 项二 子项")
    const long = doc(paragraph(text("字".repeat(200))))
    const summary = postDocSummary(long)
    expect(Array.from(summary)).toHaveLength(POST_SUMMARY_MAX)
    expect(summary.endsWith("…")).toBe(true)
    expect(postDocSummary(doc(paragraph(), paragraph(text("   "))))).toBe("")
  })

  it("搜索文本与摘要同一口径，上限 5 万码点", () => {
    expect(postDocSearchText(sample)).toBe("第一段 第二行 a = 1 引用 项一 项二 子项")
    const long = doc(paragraph(text("字".repeat(60_000))))
    expect(Array.from(postDocSearchText(long))).toHaveLength(50_000)
  })

  it("是否有内容：非空白文字或媒体算内容，上传占位不算", () => {
    expect(postDocHasContent(doc(paragraph()))).toBe(false)
    expect(postDocHasContent(doc(paragraph(text(" \t\n"))))).toBe(false)
    expect(postDocHasContent(doc({ type: "uploadPlaceholder", attrs: { kind: "image", name: "a.png" } }))).toBe(false)
    expect(postDocHasContent(doc(paragraph(text("有字"))))).toBe(true)
    expect(postDocHasContent(doc({ type: "video", attrs: { src: media("mp4") } }))).toBe(true)
  })

  it("媒体引用按「种类 + ID」去重并按出现顺序返回，各类计数分别统计", () => {
    const other = "ffffffff-9c4b-4f6a-8d5e-1f2e3d4c5b6a"
    const multi = doc(
      paragraph(text("a")),
      { type: "image", attrs: { src: media("png") } },
      { type: "blockquote", content: [{ type: "image", attrs: { src: media("png") } }, { type: "audio", attrs: { src: media("mp3", other) } }] },
      { type: "video", attrs: { src: media("mp4", other) } },
      { type: "bulletList", content: [{ type: "listItem", content: [{ type: "image", attrs: { src: media("gif", other) } }] }] },
    )
    expect(postDocMediaRefs(multi)).toEqual([
      { id: MEDIA_ID, kind: "image" },
      { id: other, kind: "audio" },
      { id: other, kind: "video" },
      { id: other, kind: "image" },
    ])
    expect(postDocMediaCounts(multi)).toEqual({ image: 3, audio: 1, video: 1 })
  })

  it("是否还有上传占位：嵌套在引用与列表里的也算", () => {
    expect(postDocHasPendingUploads(sample)).toBe(true)
    expect(postDocHasPendingUploads(doc(
      { type: "blockquote", content: [{ type: "listItem", content: [{ type: "uploadPlaceholder", attrs: { kind: "image", name: "a" } }] }] },
    ))).toBe(true)
    expect(postDocHasPendingUploads(doc(paragraph(text("干净")), { type: "image", attrs: { src: media("png") } }))).toBe(false)
  })
})
