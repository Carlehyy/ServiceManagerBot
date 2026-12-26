/**
 * 帖子正文的排版：阅读页与编辑器共用同一份，保证「写的时候看到什么，读到的就是什么」。
 *
 * 正文按 16px 排，比后台默认的 14px 大一档：这是登记在 DESIGN.md「排版」里的「长文阅读区」例外，
 * 只用于帖子正文与帖子标题。颜色全部取语义令牌，深浅色自动切换。
 * 媒体块与上传占位是编辑器节点视图里手搭的 DOM（见 postEditorNodes.ts），样式也写在这里。
 */
export const POST_CONTENT_CLASS = [
  'text-base leading-7 [overflow-wrap:anywhere]',
  '[&_p]:my-3',
  '[&_h2]:mt-8 [&_h2]:mb-3 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:tracking-tight',
  '[&_h3]:mt-6 [&_h3]:mb-2 [&_h3]:text-lg [&_h3]:font-semibold [&_h3]:tracking-tight',
  '[&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6',
  '[&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-6',
  '[&_li]:my-1 [&_li>p:first-child]:mt-0 [&_li>p:last-child]:mb-0',
  '[&_blockquote]:my-4 [&_blockquote]:border-l-2 [&_blockquote]:border-l-border [&_blockquote]:pl-4 [&_blockquote]:text-muted-foreground',
  // 代码块：等宽、可横向滚动；块里的 code 去掉全局给行内代码加的底色与边框。
  '[&_pre]:my-4 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:bg-muted/50 [&_pre]:p-4 [&_pre]:text-sm [&_pre]:leading-6',
  '[&_code]:text-sm [&_pre_code]:border-0 [&_pre_code]:bg-transparent [&_pre_code]:p-0',
  // 链接：正文色加下划线，与聊天正文一致。品牌红当文字在深色下只有 3.7:1，不够正文阅读。
  '[&_a]:underline [&_a]:underline-offset-4',
  '[&_hr]:my-6 [&_hr]:border-border',
].join(' ')

/** 阅读页里的媒体：图片最宽撑满、点击可在新标签页看原图；音视频带原生控件。 */
export const POST_MEDIA_CLASS = [
  POST_CONTENT_CLASS,
  '[&_img]:block [&_img]:h-auto [&_img]:max-w-full [&_img]:rounded-lg [&_img]:border',
  '[&_video]:my-3 [&_video]:block [&_video]:max-w-full [&_video]:rounded-lg [&_video]:border',
  '[&_audio]:my-3 [&_audio]:block [&_audio]:w-full [&_audio]:max-w-lg',
].join(' ')

/** 编辑区：正文排版之外，加上媒体块与上传占位（节点视图的 DOM）。 */
export const POST_EDITOR_CLASS = [
  POST_CONTENT_CLASS,
  '[&_.tiptap]:min-h-80 [&_.tiptap]:px-4 [&_.tiptap]:py-3 [&_.tiptap]:outline-none',
  '[&_.tiptap>:first-child]:mt-0 [&_.tiptap>:last-child]:mb-0',
  // 图片、音频、视频：外面一层细边，选中时换成焦点环。
  '[&_.post-media]:my-3 [&_.post-media]:w-fit [&_.post-media]:max-w-full [&_.post-media]:overflow-hidden [&_.post-media]:rounded-lg [&_.post-media]:ring-1 [&_.post-media]:ring-border',
  '[&_.post-media[data-selected]]:ring-2 [&_.post-media[data-selected]]:ring-ring',
  '[&_.post-media_img]:block [&_.post-media_img]:h-auto [&_.post-media_img]:max-w-full',
  '[&_.post-media_video]:block [&_.post-media_video]:max-w-full',
  '[&_.post-media_audio]:block [&_.post-media_audio]:w-72 [&_.post-media_audio]:max-w-full',
  // 上传占位：一行状态文字加一条进度条；失败的可以点，点了重试。
  '[&_.post-upload]:my-3 [&_.post-upload]:flex [&_.post-upload]:items-center [&_.post-upload]:gap-3 [&_.post-upload]:rounded-lg [&_.post-upload]:border [&_.post-upload]:bg-muted/40 [&_.post-upload]:px-3 [&_.post-upload]:py-2.5 [&_.post-upload]:text-sm',
  '[&_.post-upload[role=button]]:cursor-pointer [&_.post-upload[role=button]]:transition-colors [&_.post-upload[role=button]]:hover:bg-muted',
  '[&_.post-upload-failed]:border-destructive/30 [&_.post-upload-failed]:bg-destructive/5',
  '[&_.post-upload-body]:flex [&_.post-upload-body]:min-w-0 [&_.post-upload-body]:flex-1 [&_.post-upload-body]:flex-col [&_.post-upload-body]:gap-1.5',
  '[&_.post-upload-title]:truncate [&_.post-upload-title]:text-foreground',
  '[&_.post-upload-track]:h-1.5 [&_.post-upload-track]:overflow-hidden [&_.post-upload-track]:rounded-full [&_.post-upload-track]:bg-border',
  '[&_.post-upload-fill]:h-full [&_.post-upload-fill]:rounded-full [&_.post-upload-fill]:bg-primary [&_.post-upload-fill]:transition-[width] [&_.post-upload-fill]:duration-150',
].join(' ')
