import { Connections } from '../../../../signal/features/connections/components/connections'
import { lazy, Suspense } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import '../../../../signal/styles.css'

// 下方表格还依赖筛选、拖动和编辑表单。让上方指标与图表先独立显示。
const LinkedCampaigns = lazy(() => import('../../../../signal/features/home/components/linked-campaigns')
  .then(m => ({ default: m.LinkedCampaigns })))

export default function DashboardPage() {
  return (
    <div className="signal-home min-w-0">
      <h1 className="sr-only">运营看板</h1>
      <Connections heading={false} actions={false} fullWidth className="min-h-0">
        {connections => <Suspense fallback={<Skeleton role="status" aria-label="正在加载广告活动表现" className="h-80" />}>
          <LinkedCampaigns connections={connections} />
        </Suspense>}
      </Connections>
    </div>
  )
}
