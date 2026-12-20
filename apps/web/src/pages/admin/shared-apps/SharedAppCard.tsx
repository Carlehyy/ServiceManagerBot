import { Blocks, Flame } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { IconTile } from '@/components/reui/icon-tile'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import type { SharedApp } from './sharedAppsApi'
import { formatSharedAppTime, sharedAppOpenLabel, sharedAppOwnerLabel, sharedAppStatusLabel, sharedAppStatusVariant } from './sharedAppsFlow'

function AppStat({ label, value }: { label: string; value: string | number }) {
  return <div className="flex min-w-0 flex-col gap-0.5 rounded-lg bg-muted/60 px-2.5 py-2">
    <dt className="truncate text-xs text-muted-foreground">{label}</dt>
    <dd className="truncate text-base font-semibold tabular-nums">{value}</dd>
  </div>
}

export function SharedAppCard({ app, pending, onOpen, onPublish }: {
  app: SharedApp
  pending: boolean
  onOpen: (trigger: HTMLButtonElement) => void
  onPublish: () => void
}) {
  const updatedAt = new Date(app.updatedAt * 1000)
  const updatedLabel = formatSharedAppTime(app.updatedAt)
  const shareValue = app.published ? '已开启' : app.ownedByMe ? '未开启' : '已关闭'
  const hotTopics = app.kind === 'aihot'
  return <Card size="default" className="min-w-0" data-shared-app-card={app.id}>
    <CardHeader className="gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <IconTile variant="soft" size="default" className={hotTopics ? 'text-warning-foreground dark:text-warning' : undefined}>
          {hotTopics ? <Flame aria-hidden /> : <Blocks aria-hidden />}
        </IconTile>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-w-0 items-start justify-between gap-2">
            <CardTitle role="heading" aria-level={3} className="min-w-0 flex-1 break-words">{app.name}</CardTitle>
            <Badge variant={sharedAppStatusVariant(app)} className="shrink-0">{sharedAppStatusLabel(app)}</Badge>
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            {app.ownedByMe && <Badge variant="outline">我创建的</Badge>}
            <p className="min-w-0 break-words text-xs text-muted-foreground">{sharedAppOwnerLabel(app)}</p>
          </div>
        </div>
      </div>
    </CardHeader>
    <CardContent className="flex min-w-0 flex-1 flex-col gap-3">
      <p className="line-clamp-2 min-h-10 text-sm leading-6 text-muted-foreground">{app.description || '暂无用途说明'}</p>
      <dl className="grid grid-cols-3 gap-2">
        {hotTopics ? <>
          <AppStat label="类型" value="热点资讯" />
          <AppStat label="共享" value={shareValue} />
          <AppStat label="来源" value="AI Hot" />
        </> : <>
          <AppStat label="字段" value={app.fields.length} />
          <AppStat label="共享" value={shareValue} />
          <AppStat label="我的记录" value={app.hasMyRecord ? '已提交' : '未提交'} />
        </>}
      </dl>
    </CardContent>
    <CardFooter className="flex-wrap justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" data-shared-app-open={app.id} onClick={event => onOpen(event.currentTarget)}>{sharedAppOpenLabel()}</Button>
        {app.ownedByMe && <Button type="button" variant={app.published ? 'ghost' : 'outline'} size="sm" disabled={pending} onClick={onPublish}>
          {pending && <Spinner data-icon="inline-start" />}{app.published ? '关闭共享' : '开启共享'}
        </Button>}
      </div>
      <time className="text-xs text-muted-foreground tabular-nums" dateTime={Number.isFinite(updatedAt.getTime()) ? updatedAt.toISOString() : undefined}>
        更新于 {updatedLabel}
      </time>
    </CardFooter>
  </Card>
}

export function SharedAppCardSkeleton() {
  return <Card size="default" aria-hidden="true">
    <CardHeader className="gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <Skeleton className="size-10" />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-3 w-1/3" />
        </div>
      </div>
    </CardHeader>
    <CardContent className="flex flex-col gap-3">
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-12 w-full" />
    </CardContent>
    <CardFooter><Skeleton className="h-7 w-24" /></CardFooter>
  </Card>
}
