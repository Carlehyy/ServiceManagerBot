import { BookOpen } from 'lucide-react'
import { PageHead, EmptyState } from '@/components/layout'

/**
 * 服务经理知识库（侧栏「知识治理」分组）：旧 FAQ 工作台已下线，新能力建设中。
 * 仅保留标题与「新功能尚未开放」的空态，不再提供旧 FAQ 页面与专属组件。
 */
export function KnowledgePage() {
  return <>
    <PageHead title="服务经理知识库" desc="知识的生产、检视与发布治理" />
    <EmptyState
      icon={<BookOpen className="size-4" />}
      title="新功能尚未开放"
      desc="服务经理知识库正在建设中，上线后将在此提供知识的检视与发布管理。"
    />
  </>
}
