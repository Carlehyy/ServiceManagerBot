import {
  Blocks, Calculator, CalendarDays, ChartColumn, ClipboardList, Clock, CodeXml,
  Database, FileText, Flame, PanelsTopLeft, ShieldCheck, Sparkles, Users, Wrench, type LucideIcon,
} from 'lucide-react'
import { isAppIconPreset, type AppIconPreset } from '../../../../../smbot/src/admin/shared-web-contract'
import { IconTile } from '@/components/reui/icon-tile'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { appIconUrl, type SharedApp, type SharedAppBasics } from './sharedAppsApi'

export const presetIcons = {
  tools: [Wrench, '工具'], calculator: [Calculator, '计算器'], chart: [ChartColumn, '报表'],
  shield: [ShieldCheck, '安全'], document: [FileText, '文档'], clock: [Clock, '时钟'],
  calendar: [CalendarDays, '日历'], tasks: [ClipboardList, '清单'], database: [Database, '数据'],
  code: [CodeXml, '代码'], users: [Users, '团队'], sparkles: [Sparkles, '智能'],
} satisfies Record<AppIconPreset, [LucideIcon, string]>

export function AppIcon({ app, value, color }: {
  app: SharedApp | null; value?: SharedAppBasics['appIcon']; color?: SharedAppBasics['iconColor']
}) {
  const choice = value === undefined ? app?.appIcon : value
  const fallback = app?.kind === 'aihot' ? Flame : app?.kind === 'form' ? Blocks : PanelsTopLeft
  const Icon = isAppIconPreset(choice) ? presetIcons[choice][0] : fallback
  let src: string | undefined
  if (choice === 'custom' && app) src = appIconUrl(app)
  else if (choice?.startsWith('data:image/png;base64,')) src = choice
  else if (!choice && app?.web?.hasIcon) src = appIconUrl(app, true)
  return src
    ? <Avatar size="lg"><AvatarImage src={src} alt="" /><AvatarFallback><Icon aria-hidden /></AvatarFallback></Avatar>
    : <IconTile variant="soft" data-swatch={color === undefined ? app?.iconColor : color ?? undefined}><Icon aria-hidden /></IconTile>
}
