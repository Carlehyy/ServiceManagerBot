import { useState, type ReactNode } from 'react'
import { ChevronDown } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Progress } from '@/components/ui/progress'
import { Person } from './MemberPicker'
import { dueOrder, editable, phaseNames, type summarize, type Project, type Row } from './model'

type Props = {
  project: Project
  stats: ReturnType<typeof summarize>
  rows: Row[]
  open: (row: Row) => void
  children: ReactNode
}

function ProjectInfo({ project, rows, open }: Pick<Props, 'project' | 'rows' | 'open'>) {
  const [visible, setVisible] = useState(false)
  const milestones = rows.filter((t) => t.milestone).sort(dueOrder)
  return (
    <Popover open={visible} onOpenChange={setVisible}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" aria-label="项目详情">
          详情
          <ChevronDown data-icon="inline-end" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="项目详情"
        className="max-h-[var(--radix-popover-content-available-height)] w-96 max-w-[calc(100vw-2rem)] overflow-y-auto wrap-anywhere"
      >
        <PopoverTitle>{project.name}</PopoverTitle>
        {[
          ['项目目标', project.goal],
          ['完成条件', project.criteria],
        ].map(([name, value]) => (
          <div key={name} className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{name}</span>
            <p className="whitespace-pre-wrap">{value || '未填写'}</p>
          </div>
        ))}
        {milestones.length > 0 && (
          <div className="flex min-w-0 flex-col gap-1 border-t pt-2">
            <span className="text-xs text-muted-foreground">里程碑</span>
            {milestones.map((t) => (
              <Button
                type="button"
                key={t.id}
                variant="ghost"
                size="sm"
                title={t.title}
                onClick={() => {
                  setVisible(false)
                  open(t)
                }}
              >
                <span className="min-w-0 flex-1 truncate text-start">{t.title}</span>
                <span className="tabular-nums">{t.progress === 100 ? '已达成' : t.due}</span>
              </Button>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  )
}

function Fact({ label, children, className = '' }: { label: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={'flex min-w-0 flex-col gap-1 ' + className}>
      <dt className="flex flex-wrap items-center justify-between gap-1 text-xs text-muted-foreground">{label}</dt>
      <dd className="flex min-h-6 items-center gap-2 font-medium">{children}</dd>
    </div>
  )
}

export function ProjectHeader({ project: p, stats, rows, open, children }: Props) {
  const current = editable(p)
  const target = p.target
  const beyond = current && target && rows.some((t) => t.progress < 100 && t.due > target)
  const rate = stats.progress
  const waiting = current && stats.ready && !p.owned
  const hasNotice = current && (stats.overdue > 0 || stats.blocked > 0 || waiting)
  return (
    <>
      <FrameHeader className="shrink-0 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 @min-[36rem]:grid-cols-[minmax(0,1fr)_auto_auto]">
        <div className="flex min-w-0 items-center gap-2">
          <FrameTitle className="truncate" title={p.name}>
            {p.name}
          </FrameTitle>
          {p.eventInbox && <Button variant="outline" size="sm" asChild><a href="/smart-routing#runs/archive">分诊归档</a></Button>}
          <Badge variant={current && stats.ready ? 'success-light' : 'outline'}>{current && stats.ready ? '已完成' : phaseNames[p.phase ?? 'planning']}</Badge>
        </div>
        {(p.goal || p.criteria) && (
          <p className="col-span-2 row-start-2 truncate text-xs text-muted-foreground @min-[36rem]:col-span-1">
            {p.goal || p.criteria}
          </p>
        )}
        {hasNotice && (
          <div className="col-span-2 row-start-3 flex items-center gap-2 @min-[36rem]:col-span-1 @min-[36rem]:col-start-2 @min-[36rem]:row-span-2 @min-[36rem]:row-start-1">
            {!!stats.overdue && <Badge variant="destructive-light">{stats.overdue} 项逾期</Badge>}
            {!!stats.blocked && (
              <Badge variant={stats.overdue ? 'outline' : 'warning-light'}>{stats.blocked} 项受阻</Badge>
            )}
            {waiting && <Badge variant="outline">等待创建人结项</Badge>}
          </div>
        )}
        <div className="col-start-2 row-start-1 flex items-center gap-2 @min-[36rem]:col-start-3 @min-[36rem]:row-span-2">
          <ProjectInfo project={p} rows={rows} open={open} />
          {children}
        </div>
      </FrameHeader>
      <FramePanel fit className="shrink-0">
        <dl className="grid grid-cols-2 gap-y-2 text-sm tabular-nums @min-[36rem]:grid-cols-[1fr_1fr_1fr_1.35fr]">
          <Fact label="项目负责人" className="pe-3">
            <Person member={p.owner} />
          </Fact>
          <Fact label={beyond ? '排期超出目标日' : '目标日期'} className="border-s ps-3 @min-[36rem]:pe-3">
            {target || '未设置'}
          </Fact>
          <Fact label="里程碑" className="pe-3 @min-[36rem]:border-s @min-[36rem]:ps-3">
            {stats.milestones ? '已达成 ' + stats.achieved + '/' + stats.milestones : '未设置'}
          </Fact>
          <Fact
            label={
              <>
                <span>项目进度</span>
                {rate !== null && (
                  <span>
                    一级任务已完成 {stats.rootCompleted}/{stats.rootTotal}
                  </span>
                )}
              </>
            }
            className="border-s ps-3"
          >
            {rate === null ? (
              '暂无任务'
            ) : (
              <>
                <span>{rate}%</span>
                <Progress
                  value={rate}
                  aria-label={p.name + ' 项目进度'}
                  aria-valuetext={rate + '%，一级任务已完成 ' + stats.rootCompleted + '/' + stats.rootTotal}
                />
              </>
            )}
          </Fact>
        </dl>
      </FramePanel>
    </>
  )
}
