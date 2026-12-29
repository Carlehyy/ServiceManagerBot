import { AppOwner } from './AppOwner'
import { useRef } from 'react'
import { APP_CATEGORIES } from '../../../../../smbot/src/admin/shared-app-categories'
import { Ellipsis, Link2, Pencil, Share2, Trash2, CodeXml } from 'lucide-react'
import { toast } from 'sonner'
import { copyText } from '@/lib/clipboard'
import { Badge } from '@/components/reui/badge'
import { AppIcon } from './AppIcon'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import type { SharedApp } from './sharedAppsApi'
import { appCategory, formatSharedAppTime, sharedAppKindLabel, sharedAppOpenLabel, sharedAppStatusLabel } from './sharedAppsFlow'

export function SharedAppCard({ app, pending, onOpen, onEdit, onTrash, onPublish, onManage, market = false }: {
  app: SharedApp
  market?: boolean
  pending: boolean
  onOpen: () => void
  onEdit: () => void
  onTrash: () => void
  onPublish: () => void
  onManage: () => void
}) {
  const manage = app.ownedByMe && !market
  const trigger = useRef<HTMLButtonElement>(null)
  const afterMenu = useRef<(() => void) | null>(null)
  const canShare = app.kind !== 'web' || (app.web && app.web.id !== app.web.draftId)
  async function copyLink() {
    const ok = await copyText(new URL('/apps?app=' + encodeURIComponent(app.id), window.location.origin).href)
    if (ok) toast.success('已复制应用链接')
    else toast.error('复制失败，请进入应用后复制地址栏链接')
  }
  const updatedAt = new Date(app.updatedAt * 1000)
  return <Card size="sm" className="min-w-0" data-shared-app-card={app.id}>
    <CardHeader>
      <div className="flex min-w-0 items-start gap-3">
        <AppIcon app={app} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-2 gap-y-1">
            <CardTitle role="heading" aria-level={3} className="min-w-0 wrap-anywhere">{app.name}</CardTitle>
            <Badge variant="outline">{APP_CATEGORIES[appCategory(app)]}</Badge>
          </div>
          <p className="text-xs text-muted-foreground wrap-anywhere">
            <span>{market ? <AppOwner app={app} /> : sharedAppStatusLabel(app)}</span>
            {manage && app.web?.draftId && <> · 有草稿</>}
          </p>
        </div>
      </div>
    </CardHeader>
    <CardContent className="flex flex-1 flex-col justify-between gap-3">
      {app.description && <p className="line-clamp-2 text-sm text-muted-foreground wrap-anywhere">{app.description}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-2">
          <span>{sharedAppKindLabel(app.kind)}</span>
          {app.kind === 'web' && <span className="min-w-0 wrap-anywhere tabular-nums">{app.web?.version ?? '未上传'}</span>}
        </div>
        <time className="text-xs text-muted-foreground tabular-nums" title={formatSharedAppTime(app.updatedAt)}
          dateTime={Number.isFinite(updatedAt.getTime()) ? updatedAt.toISOString() : undefined}>更新于 {formatSharedAppTime(app.updatedAt).slice(0, 10)}</time>
      </div>
    </CardContent>
    <CardFooter className="flex-wrap gap-1">
      <Button type="button" variant="outline" size="sm" data-shared-app-open={app.id} onClick={onOpen}>{sharedAppOpenLabel()}</Button>
      {manage && <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={`更多操作 · ${app.name}`} ref={trigger} disabled={pending}>
            {pending ? <Spinner /> : <Ellipsis aria-hidden />}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" onCloseAutoFocus={event => {
          const action = afterMenu.current
          if (!action) return
          event.preventDefault()
          afterMenu.current = null
          trigger.current?.focus()
          action()
        }}>
          <DropdownMenuItem onSelect={() => { afterMenu.current = onEdit }}><Pencil />编辑信息</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => { afterMenu.current = onManage }}><CodeXml />开发应用</DropdownMenuItem>
          {canShare && <DropdownMenuItem onSelect={onPublish}><Share2 />{app.published ? '关闭共享' : '开启共享'}</DropdownMenuItem>}
          {app.published && <DropdownMenuItem onSelect={() => void copyLink()}><Link2 />复制链接</DropdownMenuItem>}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => { afterMenu.current = onTrash }}><Trash2 />删除应用</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>}
      {!manage && app.published && app.web && <Button type="button" size="icon-sm" variant="ghost" aria-label="复制应用链接"
        onClick={() => void copyLink()}><Link2 /></Button>}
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
