import { UserRound } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { avatarGlyphOf, avatarToneOf, type AvatarTone } from './sessionsFlow'

/** 仅用中性或品牌表面区分身份，不在头像底座表达在线、角色等业务状态。 */
const TONE_CLASS: Record<AvatarTone, string> = {
  brand: 'bg-accent text-accent-foreground',
  success: 'bg-secondary text-secondary-foreground',
  info: 'bg-muted text-foreground',
  warning: 'bg-background text-muted-foreground',
}

/** 人员头像：对读屏隐藏；工号没有可读首字时显示人形图标。 */
export function PersonAvatar({ name, className, size = 'default' }: {
  name: string
  className?: string
  size?: 'default' | 'sm' | 'lg'
}) {
  const glyph = avatarGlyphOf(name)
  return (
    <Avatar
      aria-hidden="true"
      size={size}
      className={cn('font-semibold', TONE_CLASS[avatarToneOf(name)], className)}
    >
      <AvatarFallback className="bg-transparent font-semibold">
        {glyph || <UserRound className="size-4" />}
      </AvatarFallback>
    </Avatar>
  )
}
