import { useId, useState, type ReactNode } from 'react'
import { ChevronDown, Diamond } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Progress } from '@/components/ui/progress'
import { Person } from './MemberPicker'
import { conflicts } from './coordination'
import { projectTasks, dueOrder, editable, phaseNames, type summarize, type Project, type Row } from './model'

type Props = {
  project: Project
  stats: ReturnType<typeof summarize>
  rows: Row[]
  open: (row: Row) => void
  children: ReactNode
}

function ProjectInfo({ project, rows, open }: Pick<Props, 'project' | 'rows' | 'open'>) {
  const [visible, setVisible] = useState(false)
  const roots = projectTasks(project).filter(t => !t.parent && !t.cancelled)
  const milestones = rows.filter(t => t.milestone && !t.cancelled).sort(dueOrder)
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
        {!!roots.length && (
          <div className="flex min-w-0 flex-col gap-1 border-t pt-2">
            <span className="font-medium">项目进度</span>
            <p className="text-xs text-muted-foreground">一级任务等权平均。已拆分任务先取子任务的平均进度，已取消的任务不计入。</p>
            <div className="flex max-h-40 flex-col gap-1 overflow-y-auto">
              {roots.map(t => (
                <div key={t.id} className="flex min-w-0 items-center justify-between gap-2 text-sm">
                  <span className="truncate" title={t.title}>{t.title}</span>
                  <span className="tabular-nums">{t.progress}%</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {milestones.length > 0 && (
          <div className="flex min-w-0 flex-col gap-1 border-t pt-2">
            <span className="font-medium">里程碑</span>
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
                <Diamond aria-hidden />
                <span className="min-w-0 flex-1 truncate text-start">{t.title}</span>
                <span className="shrink-0 text-muted-foreground tabular-nums">{t.progress === 100 ? '已达成' : t.due || '未排期'}</span>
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
  const [collapsed, setCollapsed] = useState(false)
  const summaryId = useId()
  const delays = conflicts(p)
  const affected = rows.filter(t => delays.has(t.id))
  const hasNotice = current && (affected.length > 0 || stats.overdue > 0 || stats.blocked > 0 || waiting)
  return (
    <>
      <FrameHeader className="shrink-0 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 @min-[36rem]:grid-cols-[minmax(0,1fr)_auto_auto]">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <FrameTitle className="line-clamp-2 min-w-0 wrap-anywhere" title={p.name}>
            {p.name}
          </FrameTitle>
          {p.eventInbox && <Button variant="outline" size="sm" asChild><a href="/smart-routing#runs/archive">分诊归档</a></Button>}
          <Badge variant={current && stats.ready ? 'success-light' : 'outline'}>{current && stats.ready ? '已完成' : phaseNames[p.phase ?? 'planning']}</Badge>
        </div>
        {(p.goal || p.criteria) && (
          <p className="col-span-2 row-start-2 line-clamp-2 wrap-anywhere text-xs text-muted-foreground @min-[36rem]:col-span-1">
            {p.goal || p.criteria}
          </p>
        )}
        {hasNotice && (
          <div className="col-span-2 row-start-3 flex flex-wrap items-center gap-2 @min-[36rem]:col-span-1 @min-[36rem]:col-start-2 @min-[36rem]:row-span-2 @min-[36rem]:row-start-1">
            {!!affected.length && (
              <Popover>
                <PopoverTrigger asChild>
                  <Button type="button" variant="ghost" size="xs">
                    <Badge variant="warning-light">{affected.length} 项晚于里程碑</Badge>
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="max-h-[min(16rem,var(--radix-popover-content-available-height))] max-w-[calc(100vw-2rem)] overflow-y-auto">
                  <PopoverTitle>晚于里程碑的子任务</PopoverTitle>
                  {affected.map(t => (
                    <Button type="button" variant="ghost" size="sm" key={t.id} onClick={() => open(t)}>
                      <span className="min-w-0 flex-1 truncate text-start">{t.title}</span>
                      <span>晚 {delays.get(t.id)?.days} 天</span>
                    </Button>
                  ))}
                </PopoverContent>
              </Popover>
            )}
            {!!stats.overdue && <Badge variant="destructive-light">{stats.overdue} 项逾期</Badge>}
            {!!stats.blocked && (
              <Badge variant={stats.overdue ? 'outline' : 'warning-light'}>{stats.blocked} 项受阻</Badge>
            )}
            {waiting && <Badge variant="outline">等待创建人结项</Badge>}
          </div>
        )}
        <div className="col-start-2 row-start-1 flex items-center gap-2 @min-[36rem]:col-start-3 @min-[36rem]:row-span-2">
          <Button type="button" size="icon-sm" variant="ghost" className="@min-[36rem]:hidden"
            aria-label={collapsed ? '展开项目摘要' : '收起项目摘要'} aria-expanded={!collapsed} aria-controls={summaryId}
            onClick={() => setCollapsed(v => !v)}>
            <ChevronDown aria-hidden className={collapsed ? '' : 'rotate-180'} />
          </Button>
          <ProjectInfo project={p} rows={rows} open={open} />
          {children}
        </div>
      </FrameHeader>
      <FramePanel id={summaryId} fit className={collapsed ? 'hidden shrink-0 @min-[36rem]:block' : 'shrink-0'}>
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
