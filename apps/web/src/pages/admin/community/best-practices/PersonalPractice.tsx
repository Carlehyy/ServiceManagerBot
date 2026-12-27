import { useState, type ReactNode } from 'react'
import { BookOpen, CircleCheck, Ellipsis, EyeOff, FilePenLine, FileText, Paperclip, PenLine, Send, Trash2 } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Spinner } from '@/components/spinner'
import { cn } from '@/lib/utils'
import { editPostHash, postHash } from './bestPracticesRoute'
import { CONFIRM_DELETE, CONFIRM_OFFLINE, PostConfirmDialog } from './PostConfirmDialog'
import { Cover, Files, Portrait, Reactions, line, meta, hover } from './PracticeElements'
import { formatPostTime, mediaCountsText, postBadge, postDateTime } from './postFormat'
import type { PostView, Social } from './postsApi'

const titleOf = (post: PostView) => post.title.trim() || '未命名草稿'

/** 两种个人列表共用缩略图和文字起点。窄屏与双列视图把操作移到内容下方。 */
function Entry({ post, mine = false, children }: { post: PostView; mine?: boolean; children: ReactNode }) {
  const { cover, topic } = post.extras ?? {}
  const title = titleOf(post)
  const time = mine ? post.updatedAt : post.publishedAt
  const summary = post.summary || mediaCountsText(post.mediaCounts)
  return (
    <article aria-label={title} className="min-w-0 @container/entry">
      <div className="flex h-full min-w-0 flex-col gap-3 @min-[48rem]/entry:flex-row @min-[48rem]/entry:items-center @min-[48rem]/entry:gap-5">
        <a
          href={post.status === 'published' ? postHash(post.id) : editPostHash(post.id)}
          className={cn('practice-feature flex min-w-0 flex-1 items-center gap-3 @md/entry:gap-4', hover)}
        >
          <div className="w-24 shrink-0 @sm/entry:w-32 @3xl/entry:w-36">
            {cover != null ? (
              <Cover value={cover} />
            ) : (
              <div className="practice-cover grid place-items-center text-muted-foreground">
                <FileText className="size-6" aria-hidden />
              </div>
            )}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <h2
              className="practice-entry line-clamp-2 font-semibold leading-6 @sm/entry:text-base @min-[48rem]/entry:line-clamp-1"
              title={title}
            >
              {title}
            </h2>
            {summary && <p className="hidden truncate text-muted-foreground @sm/entry:block">{summary}</p>}
            <div className={cn(line, meta, 'flex-wrap gap-y-1')}>
              {!mine && (
                <span className={cn(line, 'min-w-0 max-w-36')}>
                  <Portrait name={post.author.displayName} avatarRef={post.author.avatarRef} size="sm" />
                  <span className="truncate" title={post.author.displayName}>
                    {post.author.displayName || '同事'}
                  </span>
                </span>
              )}
              <span>{topic || '其他'}</span>
              <time className="whitespace-nowrap tabular-nums" dateTime={postDateTime(time)}>
                {formatPostTime(time)}
                {mine ? ' 更新' : ' 发布'}
              </time>
              {mine && post.status !== 'draft' && post.social && (
                <span className="tabular-nums">
                  {post.social.likes} 赞 · {post.social.comments} 评论 · {post.downloads ?? 0} 下载
                </span>
              )}
              {mine && !!post.extras?.attachments.length && (
                <span className="flex items-center gap-1">
                  <Paperclip className="size-3.5" />
                  {post.extras.attachments.length} 份附件
                </span>
              )}
            </div>
          </div>
        </a>
        {children}
      </div>
    </article>
  )
}

export type PostAction = 'publish' | 'unpublish' | 'delete'
export function Creation({
  post,
  busy,
  locked,
  onAct,
  returnFocusTo,
}: {
  post: PostView
  busy: boolean
  locked: boolean
  onAct: (action: PostAction) => Promise<void>
  returnFocusTo: () => HTMLElement | null
}) {
  const [confirm, setConfirm] = useState<'unpublish' | 'delete' | null>(null)
  const title = titleOf(post)
  const request = confirm === 'delete' ? CONFIRM_DELETE(title) : confirm === 'unpublish' ? CONFIRM_OFFLINE(title) : null
  const online = post.status === 'published'
  const draft = post.status === 'draft'
  const badge = postBadge(post.status, false)
  const StatusIcon = online ? CircleCheck : draft ? FilePenLine : EyeOff
  return (
    <Entry post={post} mine>
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 @min-[48rem]/entry:gap-5">
        <div className="flex flex-col items-start gap-1 @min-[48rem]/entry:w-24">
          <Badge variant={post.hasUnpublishedChanges ? 'warning-light' : badge.variant}>
            <StatusIcon />
            {badge.label}
          </Badge>
          {online && post.hasUnpublishedChanges && <span className={meta}>有修改未发布</span>}
        </div>
        <div className="ml-auto grid grid-cols-[5rem_5.75rem_auto] items-center gap-1">
          <Button type="button" size="sm" variant="ghost" asChild>
            <a href={editPostHash(post.id)}>
              <PenLine data-icon="inline-start" />
              {draft ? '继续写' : '编辑'}
            </a>
          </Button>
          {online ? (
            <Button type="button" size="sm" variant="ghost" disabled={locked} onClick={() => setConfirm('unpublish')}>
              <EyeOff data-icon="inline-start" />
              下线
            </Button>
          ) : (
            <Button type="button" size="sm" variant="outline" disabled={locked} onClick={() => void onAct('publish')}>
              <Send data-icon="inline-start" />
              {draft ? '发布' : '重新发布'}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" size="icon-sm" variant="ghost" aria-label={`「${title}」的操作`} disabled={locked}>
                {busy ? <Spinner /> : <Ellipsis />}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-36">
              <DropdownMenuItem asChild>
                <a href={postHash(post.id)}>
                  <BookOpen />
                  {online ? '查看发布版' : '预览'}
                </a>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" disabled={locked} onSelect={() => setConfirm('delete')}>
                <Trash2 />
                删除
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <PostConfirmDialog
        request={request}
        busy={busy}
        error=""
        onOpenChange={(open) => {
          if (!open) setConfirm(null)
        }}
        onConfirm={async () => {
          if (confirm) await onAct(confirm)
          setConfirm(null)
        }}
        returnFocusTo={returnFocusTo}
      />
    </Entry>
  )
}

export function SavedCase({
  post,
  onChange,
  reload,
}: {
  reload?: () => void
  post: PostView
  onChange: (social: Social) => void
}) {
  const files = post.extras?.attachments
  return (
    <Entry post={post}>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 @min-[48rem]/entry:gap-4">
        {!!files?.length && (
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" variant="ghost" size="sm">
                <Paperclip data-icon="inline-start" />
                {files.length} 份附件
              </Button>
            </PopoverTrigger>
            <PopoverContent aria-label="配套附件" align="end">
              <Files files={files} savedMediaIds={post.savedMediaIds} reload={reload} postId={post.id} />
            </PopoverContent>
          </Popover>
        )}
        <Reactions
          post={post}
          onChange={onChange}
          className="tabular-nums @min-[48rem]/entry:grid @min-[48rem]/entry:grid-cols-[repeat(2,minmax(3.75rem,auto))_auto]"
        />
        <Button variant="outline" size="sm" asChild>
          <a href={postHash(post.id)}>
            <BookOpen data-icon="inline-start" />
            阅读
          </a>
        </Button>
      </div>
    </Entry>
  )
}
