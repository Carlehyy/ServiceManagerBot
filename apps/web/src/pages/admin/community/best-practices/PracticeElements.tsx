import { useState } from 'react'
import { Bookmark, Heart, Download, MessageCircle, X } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectTrigger, SelectValue, SelectItem } from '@/components/ui/select'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { FileType, getFileType } from '@/components/reui/file-type'
import { cn } from '@/lib/utils'
import { postHash } from './bestPracticesRoute'
import { formatBytes, postErrorMessage } from './postFormat'
import { MEDIA_PATH, reactToPost, topics, type PostExtras, type PostView, type Attachment, type Social } from './postsApi'
import art from './practice-covers.jpg'
import './practice.css'

export const line = 'flex items-center gap-2'
export const row = 'flex min-w-0 flex-wrap items-center justify-between gap-2'
export const column = 'flex min-w-0 flex-col gap-4'
export const split =
  'grid min-w-0 items-start gap-4 @min-[55rem]/community:grid-cols-[minmax(0,1fr)_18rem] @min-[64rem]/community:grid-cols-[minmax(0,1fr)_19rem]'
export const hover = 'transition-colors hover:text-accent-foreground focus-visible:outline-2 focus-visible:outline-ring'
export const meta = 'text-xs text-muted-foreground'
export function Portrait({ name, size = 'default' }: { name: string; size?: 'default' | 'sm' | 'lg' }) {
  const id = Array.from(name).reduce((sum, c) => sum + c.charCodeAt(0), 0) % 6
  return (
    <Avatar size={size}>
      <AvatarFallback>
        <span
          role="img"
          aria-label={name}
          className="practice-portrait size-full"
          style={{ backgroundPosition: (id % 3) * 50 + '% ' + (id > 2 ? 100 : 0) + '%' }}
        />
      </AvatarFallback>
    </Avatar>
  )
}
export function Cover({ value }: { value: PostExtras['cover'] }) {
  if (value === null) return null
  const preset = typeof value === 'number'
  return (
    <div className="practice-cover">
      <div
        role={preset ? undefined : 'img'}
        aria-label={preset ? undefined : '案例封面'}
        className="practice-art size-full"
        style={{
          backgroundImage: 'url("' + (preset ? art : value) + '")',
          backgroundSize: preset ? '202% 202%' : 'cover',
          backgroundPosition: preset ? (value % 2 ? '100%' : '0%') + ' ' + (value > 1 ? '100%' : '0%') : 'center',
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
  source,
  postId,
}: {
  postId?: string
  files: Attachment[]
  remove?: (i: number) => void
  source?: string[]
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      {files.map(({ name, size, id }, i) => {
        const owner = source?.[i] ?? postId
        return (
          <div key={name + i} className={cn(line, 'min-w-0 practice-reveal')}>
            <FileType type={getFileType(name)} size="sm" />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              {source ? (
                <a href={postHash(source[i])} className={cn('truncate font-medium hover:underline', hover)} title={name}>
                  {name}
                </a>
              ) : (
                <span className="truncate text-sm font-medium" title={name}>
                  {name}
                </span>
              )}
              <span className={meta}>{formatBytes(size)}</span>
            </div>
            {remove ? (
              <Button type="button" variant="ghost" size="icon-sm" aria-label={'移除 ' + name} onClick={() => remove(i)}>
                <X />
              </Button>
            ) : (
              <Button variant="ghost" size="icon-sm" asChild>
                <a
                  href={MEDIA_PATH + '/' + id.slice(0, 2) + '/' + id + '.bin' + (owner ? '?post=' + encodeURIComponent(owner) : '')}
                  download={name}
                  aria-label={'下载 ' + name}
                >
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
        <Bookmark key={String(selected)} className={selected ? 'practice-acknowledged fill-current text-accent-foreground' : ''} />
        {full && (selected ? '已收藏' : '收藏')}
      </Button>
    </div>
  )
}
