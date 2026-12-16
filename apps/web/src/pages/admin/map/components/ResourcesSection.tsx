import { ExternalLink, FileText, FolderOpen, Map as MapIcon, Server, type LucideIcon } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'
import { RESOURCES } from '../data'
import type { ResourceEntry, ResourceGroup, ResourceKind } from '../data/types'
import { RESOURCE_KIND_LABELS } from '../labels'
import { subcategoryById } from '../links'
import { FLASH_CLASS, SectionHeader, WorkRefChip } from './bits'

const KIND_ICONS: Record<ResourceKind, LucideIcon> = { folder: FolderOpen, file: FileText, map: MapIcon, system: Server }

const ROW_CLASS = 'group flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-lg px-2 py-2'

/** 资料索引：按用途分组的导航清单。只列名称与去处，受控内容不在这里展开。 */
export function ResourcesSection({ flash }: { flash: string | null }) {
  return <section id="resources" aria-labelledby="resources-title" className="flex scroll-mt-16 flex-col gap-4">
    <SectionHeader id="resources-title" icon={FolderOpen} title="资料索引"
      desc="按用途归类，不是团队空间的完整目录。应用清单、安全等级分布等受控内容只列名称，按权限到团队空间查看；名称省略了日期后缀，以空间内的实际名称为准。"
    />
    <div className="grid gap-4 xl:grid-cols-2">
      {RESOURCES.map(group => <ResourceGroupCard key={group.id} group={group} flash={flash} />)}
    </div>
  </section>
}

function ResourceGroupCard({ group, flash }: { group: ResourceGroup; flash: string | null }) {
  const linked = group.entries.filter(entry => entry.url).length
  return <Card id={group.id} size="sm" className={cn('scroll-mt-24 gap-3 transition-shadow', flash === group.id && FLASH_CLASS)}>
    <CardHeader>
      <CardTitle asChild className="text-[15px] leading-5"><h3>{group.title}</h3></CardTitle>
      <CardDescription className="text-[13px] leading-5">
        {group.entries.length} 条{linked > 0 ? '，带链接的条目在新窗口打开' : ''}。
      </CardDescription>
      {group.url && <CardAction>
        <Button variant="outline" size="sm" asChild>
          <a href={group.url} target="_blank" rel="noopener noreferrer">
            {group.urlLabel ?? '打开'}<ExternalLink data-icon="inline-end" />
          </a>
        </Button>
      </CardAction>}
    </CardHeader>
    <CardContent>
      <ul className="flex flex-col gap-1">
        {group.entries.map(entry => <ResourceRow key={entry.id} entry={entry} />)}
      </ul>
    </CardContent>
  </Card>
}

function ResourceRow({ entry }: { entry: ResourceEntry }) {
  const Icon = KIND_ICONS[entry.kind]
  const body = <>
    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
      <Icon className="size-4" aria-hidden />
    </span>
    <span className="min-w-0 flex-1 basis-48">
      <span className="block text-[13px] font-semibold leading-5">
        {entry.title}
        {entry.url && <ExternalLink className="ml-1 inline size-3 text-muted-foreground" aria-hidden />}
      </span>
      <span className="block text-xs leading-5 text-muted-foreground">{entry.note}</span>
    </span>
    <span className="flex min-w-0 flex-wrap items-center gap-1.5">
      <Badge variant="outline">{RESOURCE_KIND_LABELS[entry.kind]}</Badge>
      {entry.workRefs.flatMap(id => {
        const inner = subcategoryById(id)
        return inner ? [<WorkRefChip key={id} inner={inner} />] : []
      })}
    </span>
  </>
  return <li>
    {entry.url
      ? <a href={entry.url} target="_blank" rel="noopener noreferrer"
          className={cn(ROW_CLASS, 'outline-none transition-colors hover:bg-secondary/60 focus-visible:ring-3 focus-visible:ring-ring/20')}
        >{body}</a>
      : <div className={ROW_CLASS}>{body}</div>}
  </li>
}
