import { UserRound } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { avatarGlyphOf, avatarToneOf, type AvatarTone } from './sessionsFlow'

/** 四种浅底色都取自设计令牌；只做装饰区分，不表达任何状态。 */
const TONE_CLASS: Record<AvatarTone, string> = {
  brand: 'bg-accent text-primary',
  success: 'bg-success/10 text-success',
  info: 'bg-cold/10 text-cold',
  warning: 'bg-warning-surface text-warning',
}

/** 人员头像：对读屏隐藏；工号没有可读首字时显示人形图标。 */
export function PersonAvatar({ name, className }: { name: string; className?: string }) {
  const glyph = avatarGlyphOf(name)
  return (
    <Avatar
      aria-hidden="true"
      className={cn('select-none text-sm font-semibold', TONE_CLASS[avatarToneOf(name)], className)}
    >
      <AvatarFallback className="bg-transparent text-sm font-semibold">
        {glyph || <UserRound className="size-4" />}
      </AvatarFallback>
    </Avatar>
  )
}
