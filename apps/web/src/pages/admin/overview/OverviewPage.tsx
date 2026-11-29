import { PageHead } from '@/components/layout'

/** 运行总览占位页（00 壳子）：业务模块图由后续任务（01）实现，本页不放任何假数据。 */
export function OverviewPage() {
  return <>
    <PageHead title="运行总览" desc="服务经理Bot 运行总览。" />
    <p className="text-sm text-muted-foreground">本版块将由后续任务实现（WeLink → 权限分流 → 业务逻辑模块图）。</p>
  </>
}
