import { APP_CATEGORIES } from '../../../../../smbot/src/admin/shared-app-categories'
import { Blocks, Flame, Link2, Pencil, PanelsTopLeft, CodeXml } from 'lucide-react'
import { toast } from 'sonner'
import { copyText } from '@/lib/clipboard'
import { Badge } from '@/components/reui/badge'
import { IconTile } from '@/components/reui/icon-tile'
import { Spinner } from '@/components/spinner'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { webAppIcon, type SharedApp } from './sharedAppsApi'
import { appCategory, formatSharedAppTime, sharedAppKindLabel, sharedAppOpenLabel, sharedAppOwnerLabel, sharedAppStatusLabel, sharedAppStatusVariant } from './sharedAppsFlow'

export function SharedAppCard({ app, pending, onOpen, onEdit, onPublish, onManage, market = false }: {
  app: SharedApp
  market?: boolean
  pending: boolean
  onOpen: () => void
  onEdit: () => void
  onPublish: () => void
  onManage?: () => void
}) {
  const manage = app.ownedByMe && !market
  const updatedAt = new Date(app.updatedAt * 1000)
  const Icon = app.kind === 'web' ? PanelsTopLeft : app.kind === 'aihot' ? Flame : Blocks
  return <Card size="sm" className="min-w-0" data-shared-app-card={app.id}>
    <CardHeader>
      <div className="flex min-w-0 items-start gap-3">
        {app.web?.hasIcon ? <Avatar size="lg"><AvatarImage src={webAppIcon(app)} alt="" />
          <AvatarFallback><Icon aria-hidden /></AvatarFallback></Avatar> : <IconTile variant="soft"><Icon aria-hidden /></IconTile>}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <CardTitle role="heading" aria-level={3} className="wrap-anywhere">{app.name}</CardTitle>
          <p className="text-xs text-muted-foreground wrap-anywhere">{manage
            ? [sharedAppKindLabel(app.kind), app.kind === 'web' && (app.web?.version ?? '未上传')].filter(Boolean).join(' · ')
            : sharedAppOwnerLabel(app)}</p>
        </div>
        {market ? <Badge variant="outline">{APP_CATEGORIES[appCategory(app)]}</Badge>
          : <Badge variant={sharedAppStatusVariant(app)}>{sharedAppStatusLabel(app)}</Badge>}
      </div>
    </CardHeader>
    <CardContent className="flex flex-1 flex-col justify-between gap-3">
      <p className="line-clamp-2 text-sm text-muted-foreground wrap-anywhere">{app.description || '暂无用途说明'}</p>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          {manage && <Badge variant="outline">{APP_CATEGORIES[appCategory(app)]}</Badge>}
          {!manage && <span>{sharedAppKindLabel(app.kind)}</span>}
          {!manage && app.web && <span className="min-w-0 truncate tabular-nums">{app.web.version}</span>}
          {manage && app.web?.draftId && <Badge variant="outline">有草稿</Badge>}
        </div>
        <time className="text-xs text-muted-foreground tabular-nums" title={formatSharedAppTime(app.updatedAt)}
          dateTime={Number.isFinite(updatedAt.getTime()) ? updatedAt.toISOString() : undefined}>更新于 {formatSharedAppTime(app.updatedAt).slice(0, 10)}</time>
      </div>
    </CardContent>
    <CardFooter className="flex-wrap gap-1">
      <Button type="button" variant="outline" size="sm" data-shared-app-open={app.id} onClick={onOpen}>{sharedAppOpenLabel()}</Button>
      {manage && app.kind === 'web' && <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onManage}><CodeXml data-icon="inline-start" />开发应用</Button>}
      {manage && <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onEdit}>
        <Pencil data-icon="inline-start" />编辑信息
      </Button>}
      {manage && app.kind !== 'web' && <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={onPublish}>
        {pending && <Spinner data-icon="inline-start" />}{app.published ? '关闭共享' : '开启共享'}
      </Button>}
      {app.published && app.web && <Button type="button" size="icon-sm" variant="ghost" aria-label="复制应用链接" title="复制应用链接"
        onClick={async () => {
          const ok = await copyText(new URL('/apps?app=' + encodeURIComponent(app.id), window.location.origin).href)
          if (ok) toast.success('已复制应用链接')
          else toast.error('复制失败，请进入应用后复制地址栏链接')
        }}><Link2 /></Button>}
    </CardFooter>
  </Card>
}

export function SharedAppCardSkeleton() {
  return <Card size="sm" aria-hidden="true">
    <CardHeader><Skeleton className="h-10 w-2/3" /></CardHeader>
    <CardContent className="flex flex-col gap-3">
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-1/2" />
    </CardContent>
    <CardFooter><Skeleton className="h-7 w-24" /></CardFooter>
  </Card>
}
