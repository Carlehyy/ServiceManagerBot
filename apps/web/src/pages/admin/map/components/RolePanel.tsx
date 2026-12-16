import { Badge } from '@/components/ui/badge'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'
import { ROLE } from '../data'
import type { RoleStatement } from '../data/types'
import { FLASH_CLASS, PendingNote, SourceRefs } from './bits'

const CARD_CLASS = 'gap-3 [--card-spacing:--spacing(4)]'
const LIST_CLASS = 'flex flex-col divide-y divide-border'

/** 岗位说明：主职责、职责边界、协作方三栏并排。定位与使命已在作战总图里，这里不重复。 */
export function RolePanel({ flash }: { flash: string | null }) {
  const partnerSources = ROLE.partners.flatMap(partner => partner.sources)
    .filter((ref, i, all) => all.findIndex(other => other.doc === ref.doc && other.loc === ref.loc) === i)

  return <div id="role" aria-labelledby="role-title"
    className={cn('flex scroll-mt-16 flex-col gap-4 rounded-2xl transition-shadow', flash === 'role' && FLASH_CLASS)}
  >
    <h3 id="role-title" className="sr-only">岗位定位、职责与协作方</h3>
    <div className="grid gap-4 xl:grid-cols-3">
      <Card className={CARD_CLASS}>
        <CardHeader>
          <CardTitle asChild className="text-base"><h4>主职责</h4></CardTitle>
          <CardDescription className="text-[13px]">材料列出的主职责，每条都标了出处。</CardDescription>
          <CardAction><Badge variant="outline">{ROLE.duties.length} 项</Badge></CardAction>
        </CardHeader>
        <CardContent>
          <ol className={LIST_CLASS}>
            {ROLE.duties.map((duty, i) => <li key={duty.id} className="flex gap-3 py-3 first:pt-0 last:pb-0">
              <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-primary font-numeric text-xs font-bold text-primary-foreground">
                {i + 1}
              </span>
              <Statement statement={duty} />
            </li>)}
          </ol>
        </CardContent>
      </Card>

      <Card className={CARD_CLASS}>
        <CardHeader>
          <CardTitle asChild className="text-base"><h4>职责边界</h4></CardTitle>
          <CardDescription className="text-[13px]">哪些事自己控制、哪些事统筹而不执行、哪些事归其他责任主体。</CardDescription>
          <CardAction><Badge variant="outline">{ROLE.boundaries.length} 条</Badge></CardAction>
        </CardHeader>
        <CardContent>
          <ol className={LIST_CLASS}>
            {ROLE.boundaries.map(boundary => <li key={boundary.id} className="py-3 first:pt-0 last:pb-0">
              <Statement statement={boundary} />
            </li>)}
          </ol>
        </CardContent>
      </Card>

      <Card className={CARD_CLASS}>
        <CardHeader>
          <CardTitle asChild className="text-base"><h4>协作方</h4></CardTitle>
          <CardDescription className="text-[13px]">按角色列出，对接人以团队空间为准。</CardDescription>
          <CardAction><Badge variant="outline">{ROLE.partners.length} 方</Badge></CardAction>
        </CardHeader>
        <CardContent>
          <ul className={LIST_CLASS}>
            {ROLE.partners.map(partner => <li key={partner.role} className="py-2.5 first:pt-0 last:pb-0">
              <p className="text-sm font-semibold leading-5">{partner.role}</p>
              <p className="mt-0.5 text-[13px] leading-5 text-muted-foreground">{partner.duty}</p>
            </li>)}
          </ul>
          <SourceRefs className="mt-3 border-t border-border pt-3" sources={partnerSources} />
        </CardContent>
      </Card>
    </div>
  </div>
}

function Statement({ statement }: { statement: RoleStatement }) {
  return <div className="min-w-0 flex-1">
    <p className="text-sm font-semibold leading-5">{statement.title}</p>
    <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{statement.text}</p>
    {statement.pending && <PendingNote className="mt-2" text={statement.pending} />}
    <SourceRefs className="mt-1.5" sources={statement.sources} />
  </div>
}
