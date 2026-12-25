import { useState } from 'react'
import { ArrowRight, Check, RotateCcw, Workflow } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'

type Stage = 'alert' | 'decision' | 'draft' | 'investigation'
const steps = ['收到告警', '选择方案', '查看结果']
const reports = {
  alert: {
    title: '订单查询响应变慢',
    body: '过去 5 分钟，平均响应时间从 0.3 秒升至 2.4 秒。已按值班规则交给订单助手。',
  },
  decision: {
    title: '下单正常，查询出现延迟',
    body: '慢请求集中在历史订单查询，暂未发现下单失败。建议先向客户说明影响范围，或继续排查慢请求。',
  },
  draft: {
    title: '客户回复草稿',
    body: '您好，部分历史订单查询响应较慢。下单功能正常，我们正在排查延迟原因，有进展会及时同步。',
  },
  investigation: {
    title: '进一步排查结果',
    body: '慢请求集中在跨月查询。建议先按月分段查询，并把慢请求样本交给研发同事复核。',
  },
}

export function HomeDemo() {
  const [stage, setStage] = useState<Stage>('alert')
  const current = stage === 'alert' ? 0 : stage === 'decision' ? 1 : 2
  const report = reports[stage]
  return <section id="examples" className="home-section grid items-center gap-8 lg:grid-cols-[2fr_3fr] lg:gap-16">
    <div className="flex flex-col items-start gap-6">
      <div className="flex items-center gap-2 font-medium"><Workflow className="size-5" aria-hidden />智能路由 · 交互演示</div>
      <h2 className="home-heading">告警先交给 AI，<br />关键决定留给你</h2>
      <p className="max-w-sm text-base leading-7 text-muted-foreground">设好分派规则，助手就能接手排查。需要你判断时，带着分析结果和建议来找你。</p>
      <a className="flex items-center gap-2 font-medium hover:underline underline-offset-4" href="/smart-routing">配置智能路由<ArrowRight className="size-4" aria-hidden /></a>
    </div>
    <div className="home-demo grid place-items-center px-3 py-10 sm:p-14">
      <Card className="w-full max-w-md">
        <CardContent className="flex flex-col gap-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-medium">
              <span className="signin-companion size-9" aria-hidden />订单助手
            </div>
            <Badge variant="outline">模拟数据</Badge>
          </div>
          <ol className="flex gap-2">
            {steps.map((name, i) => <li className="flex flex-1 flex-col gap-2 text-xs" key={name}
              aria-current={i === current ? 'step' : undefined}>
              <span className={`h-1 rounded-full transition-colors ${i <= current ? 'bg-primary' : 'bg-muted'}`} />
              <span className="flex items-center gap-1">{i < current && <Check className="size-3" aria-hidden />}{name}</span>
            </li>)}
          </ol>
          <div className="flex items-center justify-between gap-3 bg-accent p-3 text-accent-foreground">
            <div className="shrink-0">
              <p className="text-xs">近 5 分钟平均响应</p>
              <p className="text-lg font-semibold tracking-tight tabular-nums">0.3 → 2.4 秒</p>
            </div>
            <svg className="min-w-0 max-w-48" viewBox="0 0 192 48" fill="none" aria-hidden>
              <path d="M1 40 L12 39 21 41 35 38 45 40 58 36 65 38 77 33 89 37 98 32 109 34 121 25 129 28 144 12 152 16 164 7 178 12 187 6"
                stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
              <circle cx="187" cy="6" r="4" fill="currentColor" />
            </svg>
          </div>
          <div aria-live="polite" aria-atomic="true" className="min-h-32">
            <div key={stage} className="home-report flex flex-col gap-2">
              <h3 className="text-lg font-semibold tracking-tight">{report.title}</h3>
              <p className="leading-6">{report.body}</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant={current === 2 ? 'outline' : 'default'}
              onClick={() => setStage(stage === 'decision' ? 'draft' : 'decision')}>
              {stage === 'alert' ? <>查看分析<ArrowRight data-icon="inline-end" aria-hidden /></> : stage === 'decision' ? '起草回复' : '换个决定'}
            </Button>
            {stage === 'decision' && <Button type="button" variant="outline" onClick={() => setStage('investigation')}>继续排查</Button>}
            {stage !== 'alert' && <Button type="button" variant="ghost" onClick={() => setStage('alert')}>
              <RotateCcw data-icon="inline-start" aria-hidden />重演
            </Button>}
          </div>
        </CardContent>
      </Card>
    </div>
  </section>
}
