/**
 * 优秀实践编辑器的节点与扩展清单。
 *
 * - 这个模块只在导入时构造配置，不碰 DOM，所以能在 node 环境里用 ProseMirror 的 schema 校验
 *   「服务端规范化后的正文一定能被编辑器接受」（见 postDocContract.test.ts）。
 * - 图片与音频沿用官方扩展，只收紧 HTML 解析规则：只认平台内媒体地址，
 *   粘贴网页内容带进来的外链图片、data: 图片不会进正文（文件形式的图片走上传，见 PostEditor）。
 * - 视频没有官方扩展，这里自写一个：结构上与官方音频节点一致，只存 src。
 * - 上传占位（uploadPlaceholder）表示「这里将来会有一张图 / 一段音视频」：上传中显示进度，
 *   失败后显示原因，上传成功后被替换成真正的媒体节点。它只存在于工作副本里。
 */
import { Node, type Editor, type NodeViewRenderer, type NodeViewRendererProps } from '@tiptap/core'
import StarterKit from '@tiptap/starter-kit'
import Image from '@tiptap/extension-image'
import Audio from '@tiptap/extension-audio'
import Heading from '@tiptap/extension-heading'
import { CharacterCount, Placeholder } from '@tiptap/extensions'
import { isCommunityMediaSrc, POST_TEXT_LIMIT, type MediaKind } from './postDoc'

/** 只在媒体元素自己的地址是平台内媒体地址时才认这个元素。 */
const onlyCommunityMedia = (element: HTMLElement) => (isCommunityMediaSrc(element.getAttribute('src')) ? null : false)

/** 选中态落在容器上：Tiptap 只给节点视图的外层元素加选中样式。 */
function selectionHooks(dom: HTMLElement) {
  return {
    selectNode() { dom.dataset.selected = 'true' },
    deselectNode() { delete dom.dataset.selected },
  }
}

export const CommunityImage = Image.extend({
  parseHTML() {
    return [{ tag: 'img[src]', getAttrs: onlyCommunityMedia }]
  },
  addNodeView() {
    return ({ node }: NodeViewRendererProps) => {
      const dom = document.createElement('div')
      dom.className = 'post-media'
      dom.dataset.kind = 'image'
      // 容器本身不可编辑：Firefox 不会给图片加缩放手柄，也不会把它当成可拖动的原生图片。
      dom.contentEditable = 'false'
      const img = document.createElement('img')
      const sync = (attrs: Record<string, unknown>) => {
        const src = typeof attrs.src === 'string' ? attrs.src : ''
        if (img.getAttribute('src') !== src) img.setAttribute('src', src)
        const alt = typeof attrs.alt === 'string' ? attrs.alt : ''
        if (img.alt !== alt) img.alt = alt
      }
      sync(node.attrs)
      dom.appendChild(img)
      return { dom, update(updated) { sync(updated.attrs); return true }, ...selectionHooks(dom) }
    }
  },
})

/** 图片、音频、视频在编辑区里的容器：图片本身由 ProseMirror 处理点击与拖动；音视频保留原生控件，可以直接试听试看。 */
function playbackNodeView(tag: 'audio' | 'video'): NodeViewRenderer {
  return props => {
    const dom = document.createElement('div')
    dom.className = 'post-media'
    dom.dataset.kind = tag
    dom.contentEditable = 'false'
    const media = document.createElement(tag)
    media.controls = true
    media.preload = 'metadata'
    if (media instanceof HTMLVideoElement) media.playsInline = true
    let current = props.node
    const sync = () => {
      const src = typeof current.attrs.src === 'string' ? current.attrs.src : ''
      if (media.getAttribute('src') !== src) media.setAttribute('src', src)
    }
    sync()
    dom.appendChild(media)
    return {
      dom,
      update(updated) {
        if (updated.type !== current.type) return false
        current = updated
        sync()
        return true
      },
      // 播放、暂停、拖进度条是媒体元素自己的事，不交给编辑器：否则点一下播放键会变成选中这个块、丢掉光标。
      // 拖放文件进来除外，那仍然要交给编辑器。
      stopEvent: event => event.type !== 'drop' && !event.type.startsWith('drag') && media.contains(event.target as globalThis.Node),
      ignoreMutation: mutation => mutation.type !== 'selection',
      ...selectionHooks(dom),
    }
  }
}

export const CommunityAudio = Audio.extend({
  parseHTML() {
    return [{ tag: 'audio[src]', getAttrs: onlyCommunityMedia }]
  },
  addNodeView() {
    return playbackNodeView('audio')
  },
})

export const Video = Node.create({
  name: 'video',
  group: 'block',
  atom: true,
  draggable: true,
  addAttributes() {
    return {
      src: {
        default: null,
        parseHTML: element => element.getAttribute('src'),
        renderHTML: attributes => ({ src: attributes.src }),
      },
    }
  },
  parseHTML() {
    return [{ tag: 'video[src]', getAttrs: onlyCommunityMedia }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['video', { ...HTMLAttributes, controls: 'true', preload: 'metadata', playsinline: '' }]
  },
  addNodeView() {
    return playbackNodeView('video')
  },
})

export interface UploadPlaceholderOptions {
  /** 点击一个上传失败的占位块时调用；这个块对应的文件已经不在（比如刷新过页面）时 uploadId 为 null。 */
  onRetry: (editor: Editor, uploadId: string | null) => void
}

const KIND_LABEL: Record<MediaKind, string> = { image: '图片', audio: '音频', video: '视频' }

interface PlaceholderAttrs { kind: MediaKind, name: string, uploadId: string | null, progress: number | null, error: string | null }

const attrsOf = (node: { attrs: Record<string, unknown> }): PlaceholderAttrs => ({
  kind: node.attrs.kind === 'audio' || node.attrs.kind === 'video' ? node.attrs.kind : 'image',
  name: typeof node.attrs.name === 'string' ? node.attrs.name : '',
  uploadId: typeof node.attrs.uploadId === 'string' ? node.attrs.uploadId : null,
  progress: typeof node.attrs.progress === 'number' ? node.attrs.progress : null,
  error: typeof node.attrs.error === 'string' && node.attrs.error ? node.attrs.error : null,
})

export const UploadPlaceholder = Node.create<UploadPlaceholderOptions>({
  name: 'uploadPlaceholder',
  group: 'block',
  atom: true,
  selectable: true,
  addOptions() {
    return { onRetry: () => {} }
  },
  addAttributes() {
    return {
      kind: { default: 'image', parseHTML: () => 'image' },
      name: { default: '', parseHTML: () => '' },
      // uploadId 与 progress 只在编辑器里用，不进库：发给后端前会被去掉，读回来时是 null。
      uploadId: { default: null, parseHTML: () => null },
      progress: { default: null, parseHTML: () => null },
      error: { default: null, parseHTML: () => null },
    }
  },
  parseHTML() {
    return []
  },
  renderHTML() {
    return ['div', { class: 'post-upload' }, '上传未完成']
  },
  addNodeView() {
    const { onRetry } = this.options
    return ({ node, editor }: NodeViewRendererProps) => {
      let current = node
      const dom = document.createElement('div')
      dom.className = 'post-upload'
      dom.contentEditable = 'false'
      const title = document.createElement('span')
      title.className = 'post-upload-title'
      const body = document.createElement('div')
      body.className = 'post-upload-body'
      const track = document.createElement('div')
      track.className = 'post-upload-track'
      track.setAttribute('aria-hidden', 'true')
      const fill = document.createElement('div')
      fill.className = 'post-upload-fill'
      track.appendChild(fill)
      body.append(title, track)
      dom.appendChild(body)
      const render = () => {
        const attrs = attrsOf(current)
        dom.dataset.kind = attrs.kind
        const label = `${KIND_LABEL[attrs.kind]} · ${attrs.name || '未命名文件'}`
        if (attrs.error) {
          dom.classList.add('post-upload-failed')
          title.textContent = `${label}：${attrs.error}`
          fill.style.width = '0%'
          // 失败的块可以点、可以用键盘聚焦后按回车处理（重试或移除，文案里已经说明）。
          dom.setAttribute('role', 'button')
          dom.setAttribute('tabindex', '0')
          dom.setAttribute('aria-label', title.textContent ?? '')
        } else {
          dom.classList.remove('post-upload-failed')
          title.textContent = attrs.progress === null ? `${label}：准备上传…` : `${label}：上传中 ${attrs.progress}%`
          fill.style.width = `${attrs.progress ?? 0}%`
          dom.removeAttribute('role')
          dom.removeAttribute('tabindex')
          dom.removeAttribute('aria-label')
        }
      }
      render()
      const retry = () => {
        const attrs = attrsOf(current)
        if (attrs.error) onRetry(editor, attrs.uploadId)
      }
      dom.addEventListener('click', event => {
        if (!attrsOf(current).error) return
        event.preventDefault()
        event.stopPropagation()
        retry()
      })
      dom.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        if (!attrsOf(current).error) return
        event.preventDefault()
        retry()
      })
      return {
        dom,
        update(updated) {
          if (updated.type !== current.type) return false
          current = updated
          render()
          return true
        },
        // 失败的块自己响应点击（重试或移除），不当作选中处理；上传中的照常可以选中后删除。
        stopEvent: event => Boolean(attrsOf(current).error) && event.type === 'click',
        ignoreMutation: mutation => mutation.type !== 'selection',
      }
    }
  },
})

export interface PostEditorExtensionOptions {
  onRetry: (editor: Editor, uploadId: string | null) => void
}

/** 正文里的标题：只开 2、3 级（1 级留给帖子标题）；不带级别属性的标题按 2 级算，而不是官方默认的 1 级。 */
export const PostHeading = Heading.extend({
  addAttributes() {
    const parent = this.parent?.() ?? {}
    return { ...parent, level: { ...parent.level, default: 2 } }
  },
}).configure({ levels: [2, 3] })

/** 编辑器用的全部扩展。 */
export function postEditorExtensions(options: PostEditorExtensionOptions = { onRetry: () => {} }) {
  return [
    StarterKit.configure({
      heading: false,
      // 编辑时点链接是定位光标，不是跳走。
      link: { openOnClick: false },
    }),
    PostHeading,
    CommunityImage.configure({ inline: false, allowBase64: false }),
    CommunityAudio.configure({ addPasteHandler: false }),
    Video,
    UploadPlaceholder.configure({ onRetry: options.onRetry }),
    Placeholder.configure({ placeholder: '写下实践的背景、做法和效果…' }),
    CharacterCount.configure({ limit: POST_TEXT_LIMIT }),
  ]
}
