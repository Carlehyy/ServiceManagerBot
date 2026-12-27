import { MaterialBookmark } from './PracticeSaves'
import { useState } from 'react'
import { Bookmark, Heart, Download, MessageCircle, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectTrigger, SelectValue, SelectItem } from '@/components/ui/select'
import { FileType, getFileType } from '@/components/reui/file-type'
import { cn } from '@/lib/utils'
import { postHash } from './bestPracticesRoute'
import { formatBytes, postErrorMessage } from './postFormat'
import { attachmentUrl, reactToPost, topics, type PostExtras, type PostView, type Attachment, type Social } from './postsApi'
import art from './practice-covers.jpg'
import extraArt from './practice-covers-extra.jpg'
import './practice.css'

export const line = 'flex items-center gap-2'
export const row = 'flex min-w-0 flex-wrap items-center justify-between gap-2'
export const column = 'flex min-w-0 flex-col gap-4'
export const split =
  'grid min-w-0 grid-cols-1 items-start gap-4 @min-[59rem]/community:grid-cols-[minmax(0,1fr)_18rem] @min-[64rem]/community:grid-cols-[minmax(0,1fr)_19rem]'
export const hover = 'transition-colors hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring'
export const meta = 'text-xs text-muted-foreground'
export { AccountAvatar as Portrait } from '@/components/account-avatar'
export function Cover({ value }: { value: PostExtras['cover'] }) {
  if (value === null) return null
  const preset = typeof value === 'number'
  // 前四张沿用原来的图集和编号，后十二张按三列四行排列。
  const extra = preset && value >= 4
  const index = preset ? (extra ? value - 4 : value) : 0
  const cols = extra ? 3 : 2
  const rows = extra ? 4 : 2
  return (
    <div className="practice-cover">
      <div
        role={preset ? undefined : 'img'}
        aria-label={preset ? undefined : '案例封面'}
        className="practice-art size-full"
        style={{
          backgroundImage: 'url("' + (extra ? extraArt : preset ? art : value) + '")',
          backgroundSize: preset ? (extra ? '306% 408%' : '202% 202%') : 'cover',
          backgroundPosition: preset
            ? ((index % cols) * 100) / (cols - 1) + '% ' + (Math.floor(index / cols) * 100) / (rows - 1) + '%'
            : 'center',
        }}
      />
    </div>
  )
}
export function Category({
  id,
  value,
  onChange,
  all = false,
}: {
  id?: string
  value: string
  onChange: (s: string) => void
  all?: boolean
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger id={id} aria-label="业务场景">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {(all ? ['全部场景', ...topics] : topics).map((t) => (
          <SelectItem key={t} value={t}>
            {t}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
export function Files({
  files,
  remove,
  postId,
  savedMediaIds,
  reload,
}: {
  savedMediaIds?: string[]
  reload?: () => void
  postId?: string
  files: Attachment[]
  remove?: (i: number) => void
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {files.map(({ name, size, id }, i) => {
        return (
          <div key={name + i} className={cn(line, 'min-w-0 practice-reveal')}>
            <FileType type={getFileType(name)} size="sm" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-sm font-medium" title={name}>
                {name}
              </span>
              <span className={meta}>{formatBytes(size)}</span>
            </div>
            {postId && savedMediaIds && (
              <MaterialBookmark postId={postId} file={{ id, name }} saved={savedMediaIds.includes(id)} reload={reload} compact />
            )}
            {remove ? (
              <Button type="button" variant="ghost" size="icon-sm" aria-label={'移除 ' + name} onClick={() => remove(i)}>
                <X />
              </Button>
            ) : (
              <Button variant="ghost" size="icon-sm" asChild>
                <a href={attachmentUrl(id, postId)} download={name} aria-label={'下载 ' + name}>
                  <Download />
                </a>
              </Button>
            )}
          </div>
        )
      })}
    </div>
  )
}

export function Reactions({
  post,
  full = false,
  className,
  onChange,
}: {
  post: PostView
  full?: boolean
  className?: string
  onChange: (social: Social) => void
}) {
  const [busy, setBusy] = useState(false)
  if (post.status !== 'published' || !post.social) return null
  const { liked, saved: selected, likes, comments } = post.social
  async function toggle(kind: 'like' | 'save') {
    if (busy) return
    setBusy(true)
    try {
      const next = await reactToPost(post.id, kind, kind === 'like' ? !liked : !selected)
      onChange(next)
      if (kind === 'save') toast(next.saved ? '已加入我的收藏' : '已取消收藏')
    } catch (e) {
      toast.error(postErrorMessage(e, '操作失败，请重试'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className={cn('flex items-center text-muted-foreground', className)}>
      {!full && (
        <Button variant="ghost" size="sm" asChild>
          <a href={postHash(post.id)} aria-label={'评论 ' + comments}>
            <MessageCircle />
            {comments}
          </a>
        </Button>
      )}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={liked ? '取消点赞' : '点赞'}
        disabled={busy}
        aria-pressed={liked}
        onClick={() => toggle('like')}
      >
        <Heart key={String(liked)} className={liked ? 'practice-acknowledged fill-current text-accent-foreground' : ''} />
        {likes}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size={full ? 'sm' : 'icon-sm'}
        aria-label={selected ? '取消收藏' : '收藏'}
        disabled={busy}
        aria-pressed={selected}
        onClick={() => toggle('save')}
      >
        <Bookmark
          key={String(selected)}
          className={selected ? 'practice-acknowledged fill-current text-accent-foreground' : ''}
        />
        {full && (selected ? '已收藏' : '收藏')}
      </Button>
    </div>
  )
}
