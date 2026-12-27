import { useEffect, useState } from 'react'
import { Bookmark } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api } from '@/lib/api'
import { bestPracticesHash } from './bestPracticesRoute'
import { postErrorMessage } from './postFormat'
import type { Attachment, SavedCounts } from './postsApi'

export const materialSavesPath = '/api/community/material-saves'

export function SavedTabs({ files = false, counts }: { files?: boolean; counts?: SavedCounts }) {
  return (
    <Tabs
      value={files ? 'files' : 'cases'}
      onValueChange={(value) => {
        window.location.hash = bestPracticesHash({ view: value === 'files' ? 'savedFiles' : 'saved' })
      }}
    >
      <TabsList variant="line" aria-label="收藏类型">
        <TabsTrigger value="cases" aria-label="收藏的案例">
          <span><span className="hidden @min-[24rem]/community:inline">收藏的</span>案例</span>
          <span className="min-w-5 tabular-nums">{counts?.cases}</span>
        </TabsTrigger>
        <TabsTrigger value="files" aria-label="收藏的资料">
          <span><span className="hidden @min-[24rem]/community:inline">收藏的</span>资料</span>
          <span className="min-w-5 tabular-nums">{counts?.files}</span>
        </TabsTrigger>
      </TabsList>
    </Tabs>
  )
}

export function MaterialBookmark({
  postId,
  file,
  saved = false,
  compact,
  reload,
  disabled,
}: {
  postId: string
  file: Pick<Attachment, 'id' | 'name'>
  saved?: boolean
  compact?: boolean
  disabled?: boolean
  reload?: () => void
}) {
  const [active, setActive] = useState(saved)
  const [pending, setPending] = useState(false)
  useEffect(() => setActive(saved), [saved, postId, file.id])
  const label = (active ? '取消收藏资料 ' : '收藏资料 ') + file.name
  async function toggle() {
    if (pending || disabled) return
    setPending(true)
    try {
      await api('PUT', materialSavesPath, { postId, mediaId: file.id, active: !active })
      setActive(!active)
      toast(active ? '已取消收藏资料' : '已加入收藏的资料')
      reload?.()
    } catch (error) {
      toast.error(postErrorMessage(error, '更新收藏失败，请重试'))
    } finally {
      setPending(false)
    }
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size={compact ? 'icon-sm' : 'sm'}
      title={label}
      aria-label={label}
      aria-pressed={active}
      disabled={disabled || pending}
      onClick={toggle}
    >
      <Bookmark className={active ? 'fill-current text-primary' : undefined} data-icon={compact ? undefined : 'inline-start'} />
      {!compact && (active ? '已收藏' : '收藏')}
    </Button>
  )
}
