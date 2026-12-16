import { BookMarked } from 'lucide-react'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { SOURCES } from '../data'

/** 出处与口径：列出地图引用的材料，并解释两种标记的含义。 */
export function SourcesCard() {
  return <section id="sources" aria-labelledby="sources-title" className="scroll-mt-24">
    <Card size="sm" className="gap-3">
      <CardHeader>
        <CardTitle asChild className="flex items-center gap-2 text-[15px] leading-5">
          <h3><BookMarked className="size-4 text-primary" aria-hidden />出处与口径</h3>
        </CardTitle>
        <CardDescription className="text-[13px] leading-5">
          地图内容在开发时预置、随代码维护，每条内容都带出处。「口径待确认」表示材料之间说法不一或尚未定论，「待补充」表示材料没有写到、尚未核实；受控内容以团队空间为准。
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="grid gap-x-8 gap-y-3 md:grid-cols-2">
          {SOURCES.map(doc => <li key={doc.id} className="flex flex-col gap-0.5">
            <p className="text-[13px] font-semibold leading-5">
              {doc.title}
              {doc.version && <span className="ml-1.5 font-numeric text-xs font-medium text-muted-foreground">{doc.version}</span>}
            </p>
            {doc.note && <p className="text-xs leading-5 text-muted-foreground">{doc.note}</p>}
          </li>)}
        </ul>
      </CardContent>
    </Card>
  </section>
}
