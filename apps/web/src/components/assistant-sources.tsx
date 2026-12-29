import { useState } from 'react'
import { ExternalLink } from 'lucide-react'
import { Card, CardContent, CardTitle } from '@/components/ui/card'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { ChartBlock } from './ai-content/AIContent'
import type { BriefSource, ReplyReferences } from '../../../smbot/src/personal-assistant/references'

export default function AssistantSources({ references, navigate, open }: {
  references: ReplyReferences; navigate: () => void; open: (value: BriefSource) => void
}) {
  const [chart, toggle] = useState(false)
  const { rows, brief } = references
  const points = rows.flatMap((r, i) => r.progress === null ? [] : [{ label: (i + 1) + ' · ' + r.title, value: r.progress }])
  return <>
    {brief && <Card size="sm" className="min-w-0">
      <CardContent className="flex flex-wrap items-center gap-2">
        <CardTitle>{brief.day} · {brief.period === 'morning' ? '晨报' : '晚报'}</CardTitle>
        <span className="mr-auto text-xs text-muted-foreground">工作简报 · {brief.count} 条记录</span>
        <Button type="button" size="sm" variant="outline" onClick={() => open(brief)}>查看简报与事项</Button>
      </CardContent>
    </Card>}
    {!!rows.length && <Card size="sm" className="min-w-0">
      <CardContent className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>{rows.every(r => r.taskId) ? '任务清单' : '项目进展'}</CardTitle>
          <span className="mr-auto text-xs text-muted-foreground">来源 · 项目管理当前记录</span>
          {!!points.length && <Button type="button" variant="outline" size="sm" aria-expanded={chart}
            onClick={() => toggle(!chart)}>{chart ? '收起进度图' : '查看进度图'}</Button>}
        </div>
        {chart && !!points.length && <ChartBlock source="平台查询 · 当前记录"
          spec={{ version: 1, type: 'bar', title: '完成进度', unit: '%', points }}
          fallback={<span>图表不可用，请查看下方记录</span>} />}
        <div className="flex max-h-80 min-w-0 flex-col gap-3 overflow-auto">
          {rows.map(r => <div className="flex flex-col gap-1 wrap-anywhere" key={r.taskId ?? r.projectId}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="mr-auto font-medium">{r.title}</span>
              <span className="tabular-nums">{r.progress === null ? '暂无进度' : r.progress + '%'}</span>
              <Button size="sm" variant="ghost" asChild>
                <a href={'/todo#projects/' + r.projectId + (r.taskId ? '/' + r.taskId : '')} onClick={navigate}>
                  {r.taskId ? '任务详情' : '进入项目'}<ExternalLink />
                </a>
              </Button>
            </div>
            {r.progress !== null && <Progress value={r.progress} aria-label={r.title} />}
            <span className="text-xs text-muted-foreground">
              {r.taskId ? r.project + (r.due ? ' · 截止 ' + r.due : '') : '已完成 ' + r.completed + ' / ' + r.total + ' 项任务'}
            </span>
            {!!(r.blocked || r.overdue) && <div className="flex flex-wrap items-center gap-2">
              {!!r.blocked && <Badge variant="warning-light">受阻 {r.blocked}</Badge>}
              {!!r.overdue && <Badge variant="destructive-light">逾期 {r.overdue}</Badge>}
              {r.reason && <span>{r.reason}</span>}
              <span className="text-xs text-muted-foreground">{r.blocked ? '建议与负责人核对阻碍和解除条件' : '建议核对交付情况并重新评估日期'}</span>
            </div>}
          </div>)}
        </div>
      </CardContent>
    </Card>}
  </>
}
