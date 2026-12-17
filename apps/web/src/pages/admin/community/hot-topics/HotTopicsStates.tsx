import { TriangleAlert } from 'lucide-react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import { Skeleton } from '@/components/ui/skeleton'
import { TimelineDay, TimelineEntry } from './HotTopicsTimeline'

/** 首载复用时间轴版式；读屏播报由面板里常驻的状态文案负责。 */
export function HotTopicsSkeleton() {
  return <div aria-hidden="true">
    <TimelineDay heading={<Skeleton className="h-6 w-20" />}>
      {Array.from({ length: 5 }, (_, index) => <TimelineEntry
        key={index}
        clock={<Skeleton className="h-4 w-9" />}
        meta={<>
          <Skeleton className="h-4 w-24" />
          <Skeleton className="ml-auto h-4 w-16" />
        </>}
      >
        <Skeleton className="h-6 w-3/5" />
        <div className="flex flex-col gap-2 py-1">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-4/5" />
        </div>
        <Skeleton className="h-5 w-16" />
      </TimelineEntry>)}
    </TimelineDay>
  </div>
}

export function HotTopicsError({ message, onRetry, pending = false }: {
  message: string
  onRetry: () => void
  pending?: boolean
}) {
  return <Alert variant="destructive">
    <TriangleAlert aria-hidden="true" />
    {/* 标题自带单行截断，只放固定短句；具体原因放进说明行才不会被截掉。 */}
    <AlertTitle>热点话题加载失败</AlertTitle>
    <AlertDescription>{message}</AlertDescription>
    <AlertAction>
      <Button type="button" variant="outline" size="sm" onClick={onRetry} disabled={pending}>
        {pending ? <Spinner data-icon="inline-start" /> : null}重试
      </Button>
    </AlertAction>
  </Alert>
}

export function HotTopicsEmpty({ title = '暂无热点话题', desc = '还没有可展示的社区动态，请稍后再来查看' }: {
  title?: string
  desc?: string
} = {}) {
  return <Empty>
    <EmptyHeader>
      <EmptyTitle>{title}</EmptyTitle>
      <EmptyDescription>{desc}</EmptyDescription>
    </EmptyHeader>
  </Empty>
}
