import { Badge } from '@/components/reui/badge'
import type { KnowledgeDocument } from './memberApi'
import { documentBadges } from './memberFlow'

export function DocumentStatus({ item }: { item: KnowledgeDocument }) {
  return <span className="inline-flex min-w-0 flex-wrap items-center gap-1">
    {documentBadges(item).map(b => <Badge key={b.label} variant={b.variant}>{b.label}</Badge>)}
  </span>
}
