import { PageHead } from '@/components/layout'

/** 会话记录占位页（00 壳子）：会话列表与详情由后续任务（05）实现，本页不放任何假会话数据。 */
export function SessionsPage() {
  return <>
    <PageHead title="会话记录" desc="服务经理Bot 会话记录。" />
    <p className="text-sm text-muted-foreground">本版块将由后续任务实现（分页会话列表、状态与详情、工具执行过程查看）。</p>
  </>
}
