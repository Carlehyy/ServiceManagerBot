import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress } from '@/components/ui/progress'
import { volume, closed, dateAt } from './sample'
import { useState } from 'react'

const reports = [
  {
    id: 'funnel',
    label: '转化漏斗',
    title: '工单处理漏斗',
    note: '近 7 天创建的工单，按到达各处理阶段的数量统计',
    unit: '单',
    rows: [
      ['新建', 285],
      ['已分派', 283],
      ['已响应', 279],
      ['已解决', 274],
      ['已回访', 191],
    ],
  },
  {
    id: 'retention',
    label: '留存分析',
    title: '新成员每周留存',
    note: '四周前首次使用工作台的 80 名成员中，每周仍在使用的人数',
    unit: '人',
    rows: [
      ['首次使用', 80],
      ['第 1 周', 68],
      ['第 2 周', 61],
      ['第 3 周', 52],
      ['第 4 周', 48],
    ],
  },
  {
    id: 'features',
    label: '功能使用',
    title: '模块使用覆盖率',
    note: '近 7 天访问过对应模块的成员占全部 120 名活跃成员的比例',
    unit: '人',
    rows: [
      ['数字员工', 106],
      ['作战地图', 93],
      ['知识治理', 79],
      ['开放社区', 62],
      ['轻量应用', 48],
    ],
  },
] as const

export function Analytics() {
  return (
    <Tabs defaultValue="trend" className="min-w-0 gap-4">
      <div className="overflow-x-auto">
        <TabsList aria-label="分析维度">
          <TabsTrigger value="trend">指标趋势</TabsTrigger>
          {reports.map((report) => (
            <TabsTrigger key={report.id} value={report.id}>
              {report.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      <TabsContent value="trend">
        <Trend />
      </TabsContent>
      {reports.map((report) => (
        <TabsContent key={report.id} value={report.id}>
          <Card>
            <CardHeader>
              <CardTitle>{report.title}</CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-6">
              <p className="text-muted-foreground">{report.note}</p>
              {report.rows.map(([label, value]) => {
                const percent = Math.round((value * 100) / (report.id === 'features' ? 120 : report.rows[0][1]))
                return (
                  <div key={label} className="grid grid-cols-[5rem_minmax(0,1fr)_4rem_3rem] items-center gap-2">
                    <span>{label}</span>
                    <Progress value={percent} aria-label={label} />
                    <span className="text-right tabular-nums">
                      {value} {report.unit}
                    </span>
                    <span className="text-right text-muted-foreground tabular-nums">{percent}%</span>
                  </div>
                )
              })}
            </CardContent>
          </Card>
        </TabsContent>
      ))}
    </Tabs>
  )
}

export function Trend() {
  const [period, setPeriod] = useState('7')
  const data = volume.slice(-Number(period))
  const resolved = closed.slice(-data.length)
  const sum = (items: number[]) => items.reduce((a, b) => a + b, 0)
  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>工单处理趋势</CardTitle>
          <Tabs value={period} onValueChange={setPeriod}>
            <TabsList aria-label="统计周期">
              {['7', '14'].map((days) => (
                <TabsTrigger key={days} value={days}>
                  近 {days} 天
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
          <span>新建 {sum(data)} 单</span>
          <span>已解决 {sum(resolved)} 单</span>
          <span>解决率 {((sum(resolved) / sum(data)) * 100).toFixed(1)}%</span>
        </div>
        <div className="flex h-52 gap-2 border-b" aria-label="每日新建与解决数量">
          {data.map((n, i) => {
            const day = i + 1 - data.length
            const label = dateAt(day) + ' 新建 ' + n + ' 单，解决 ' + resolved[i] + ' 单'
            return (
              <div key={i} className="flex min-w-0 flex-1 flex-col items-center justify-end gap-1" title={label}>
                <span className="sr-only">{label}</span>
                <span className="text-xs tabular-nums">{n}</span>
                <div className="flex w-full max-w-10 items-end gap-0.5" style={{ height: n * 3 }}>
                  <div className="h-full flex-1 rounded-t-sm bg-muted-foreground/30" />
                  <div className="flex-1 rounded-t-sm bg-primary" style={{ height: resolved[i] * 3 }} />
                </div>
              </div>
            )
          })}
        </div>
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          {dateAt(1 - data.length)}
          <span className="flex items-center gap-2">
            <i className="size-2 rounded-full bg-muted-foreground/30" />
            新建
            <i className="size-2 rounded-full bg-primary" />
            已解决
          </span>
          今天
        </div>
      </CardContent>
    </Card>
  )
}
