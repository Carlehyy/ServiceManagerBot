import type { ReactNode, Ref } from 'react'
import { Paperclip } from 'lucide-react'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Badge } from '@/components/reui/badge'
import { Separator } from '@/components/ui/separator'
import { cn } from '@/lib/utils'
import { Cover, Files, column, line, meta } from './PracticeElements'
import { PostBody } from './PostBody'
import type { PostDoc } from './postDoc'
import type { Attachment, PostExtras } from './postsApi'

/** 阅读与发布前预览共用正文、摘要和封面排版。 */
export function CaseArticle({
  title,
  doc,
  extras,
  titleRef,
  byline,
  notice,
}: {
  title: string
  doc: PostDoc
  extras?: PostExtras
  titleRef?: Ref<HTMLHeadingElement>
  byline?: ReactNode
  notice?: ReactNode
}) {
  return (
    <article aria-labelledby="practice-heading" className={cn(column, '@container/article')}>
      <header className="flex min-w-0 flex-col gap-4 @lg/article:flex-row @lg/article:items-start">
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          <h2
            id="practice-heading"
            ref={titleRef}
            tabIndex={-1}
            className="practice-entry text-2xl font-semibold tracking-tight outline-none"
          >
            {title || '未命名案例'}
          </h2>
          <div className={cn(line, 'flex-wrap', meta)}>
            {byline}
            <Badge variant="outline">{extras?.topic ?? '其他'}</Badge>
            {extras?.weekly && <Badge variant="outline">本周话题</Badge>}
          </div>
          {extras?.summary && <p className="practice-entry leading-6 text-muted-foreground">{extras.summary}</p>}
        </div>
        {extras?.cover != null && (
          <div className="w-full shrink-0 @lg/article:w-40 @2xl/article:w-48">
            <Cover value={extras.cover} />
          </div>
        )}
      </header>
      {notice}
      <Separator />
      <PostBody doc={doc} className="min-w-0 [&>:first-child]:mt-0 [&>:last-child]:mb-0" />
    </article>
  )
}

export function Materials({ files, postId, savedMediaIds }: { savedMediaIds?: string[]; postId?: string; files?: Attachment[] }) {
  if (!files?.length) return null
  return (
    <Frame dense spacing="default" aria-label="配套附件">
      <FrameHeader>
        <div className={cn(line, 'min-h-8 justify-between')}>
          <FrameTitle className={line}>
            <Paperclip className="size-4" />
            配套附件
          </FrameTitle>
          <span className={meta}>{files.length} 份</span>
        </div>
      </FrameHeader>
      <FramePanel>
        <Files files={files} savedMediaIds={savedMediaIds} postId={postId} />
      </FramePanel>
    </Frame>
  )
}
