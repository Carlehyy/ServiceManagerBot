import { routeLabel } from '@/lib/router'
import { useRef, useState } from 'react'
import { ArrowRight, Moon, Sunrise, Waypoints } from 'lucide-react'
import { AssistantCat } from '@/components/assistant-cat'
import { Badge } from '@/components/reui/badge'
import { Bubble, BubbleContent } from '@/components/ui/bubble'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Message } from '@/components/ui/message'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'

const examples = [
  {
    label: '委派任务',
    question: '把昨晚的割接记录交给交付助理，整理一份验收清单。',
    answer: '交付助理已整理好清单。3 处门禁都通过了复测，12 路视频里有 2 路仍有延迟。建议先复查这两路，再请客户签字。',
    source: '执行助手 · 交付助理',
  },
  {
    label: '个人记忆',
    question: '按我习惯的格式，写一句今天的项目日报。',
    answer: '风险：东门 2 路视频仍有延迟，可能影响下午验收。进展：园区网络已切换，3 处门禁复测通过。',
    source: '我的偏好 · 日报先说风险，再说进展',
  },
  {
    label: '跟进项目',
    question: '滨江园区项目里，今天我还要跟进什么？',
    answer: '你负责的两项任务今天到期。11 点前收齐东门复测记录，下午 3 点和客户核对验收清单。第一项还没完成。',
    source: `${routeLabel('/todo')} · 滨江园区网络升级`,
  },
]

export function PersonalAgent() {
  return <section id="personal" className="home-section grid items-center gap-8 lg:grid-cols-[4fr_5fr] lg:gap-16">
    <div className="flex flex-col items-start gap-5">
      <div className="flex items-center gap-2 font-medium"><AssistantCat portrait />超级助理 · Personal Agent</div>
      <h2 className="home-heading">一个助理，<br />调动团队的专长</h2>
      <p className="max-w-md text-base leading-7 text-muted-foreground">
        把汇报偏好存进记忆，把常用流程写成个人技能。准备验收时，让它按你的习惯写日报、查任务，再把清单交给你有权调用的交付助理整理。
      </p>
      <p className="text-sm text-muted-foreground">已开通预览的成员可点击工作区侧栏小猫旁的助理名称。</p>
      <a className="flex items-center gap-2 font-medium hover:underline underline-offset-4" href="#future">
        看看未来的一天<ArrowRight className="size-4" aria-hidden />
      </a>
    </div>
    <div className="home-agent grid place-items-center p-3 sm:p-10">
      <Card className="w-full min-w-0 max-w-lg">
        <CardHeader>
          <CardTitle className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2"><AssistantCat portrait />超级助理</span>
            <Badge variant="outline">模拟对话</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <Tabs defaultValue={examples[0].label} className="gap-5">
            <TabsList className="w-full" aria-label="超级助理示例">
              {examples.map(({ label }) => <TabsTrigger key={label} value={label}>{label}</TabsTrigger>)}
            </TabsList>
            {examples.map(({ label, question, answer, source }) => (
              <TabsContent key={label} value={label} className="flex min-h-56 flex-col gap-4">
                <Message align="end"><Bubble align="end"><BubbleContent>{question}</BubbleContent></Bubble></Message>
                <Message><Bubble variant="muted"><BubbleContent>{answer}</BubbleContent></Bubble></Message>
                <p className="text-xs text-muted-foreground">{source}</p>
              </TabsContent>
            ))}
          </Tabs>
        </CardContent>
      </Card>
    </div>
  </section>
}

const briefings = [
  { label: '晨报', time: '08:30', icon: Sunrise },
  { label: '决策', time: '11:00', icon: Waypoints },
  { label: '晚报', time: '18:00', icon: Moon },
]

type Decision = 'pending' | 'split' | 'wait'
const evening = {
  pending: {
    title: '复测已完成，验收安排待你确认',
    result: '交付助理已备好验收材料。调整计划需要你确认，助理没有向客户承诺新的交付日期。',
    next: '明早先更换设备。验收时间等你确认后，再和客户约定。',
  },
  split: {
    title: '首批已签收，明天补验两路视频',
    result: '按你的决定，客户下午已签收 3 处门禁和 10 路视频。原计划中的东门两路视频转为单独验收。',
    next: '明早更换设备，网络助手跟进复测。交付助理负责补验清单。',
  },
  wait: {
    title: '整体验收已改约到明天下午',
    result: '按你的决定，今天没有分批签收。交付助理已更新计划，客户同意明天一次验收。',
    next: '明早更换设备，网络助手复查全部 12 路视频。下午 3 点与客户一起验收。',
  },
}

function BriefRows({ rows }: { rows: [string, string][] }) {
  return <dl className="flex flex-col gap-3">
    {rows.map(([label, body]) => <div key={label} className="grid items-baseline gap-1 sm:grid-cols-[6rem_1fr] sm:gap-4">
      <dt className="font-medium">{label}</dt>
      <dd className="text-muted-foreground">{body}</dd>
    </div>)}
  </dl>
}

export function EveningReport({ choice }: { choice: Decision }) {
  const report = evening[choice]
  return <>
    <h3 className="text-lg font-semibold tracking-tight">{report.title}</h3>
    <BriefRows rows={[
      ['今日结果', report.result],
      ['明日安排', report.next],
      ['复盘建议', '把设备检查提前到割接前，避免下次到验收当天才发现延迟。'],
    ]} />
  </>
}

export function FutureWork() {
  const [period, setPeriod] = useState('晨报')
  const [choice, setChoice] = useState<Decision>('pending')
  const timeline = useRef<HTMLDivElement>(null)
  function advance(label: string, decision?: Decision) {
    if (decision) setChoice(decision)
    setPeriod(label)
    // 页内按钮切换后，把键盘焦点交给新的时间点。
    timeline.current?.querySelector<HTMLButtonElement>(`[data-period="${label}"]`)?.focus()
  }
  return <section id="future" className="home-section flex flex-col items-center gap-7">
    <div className="flex flex-col items-center gap-4 text-center">
      <Badge variant="outline">未来构想 · 尚未上线</Badge>
      <h2 className="home-heading">你定方向，助理协调团队</h2>
      <p className="max-w-xl text-base leading-7 text-muted-foreground">你设定授权范围，专业助手各自推进工作。遇到需要你决定的事，超级助理会带着原因、影响和建议来找你。</p>
    </div>
    <Tabs value={period} onValueChange={setPeriod} className="w-full max-w-3xl items-center gap-6">
      <TabsList ref={timeline} variant="line" className="w-full" aria-label="未来协作时间线">
        {briefings.map(({ label, time, icon: Icon }) => (
          <TabsTrigger key={label} value={label} data-period={label}>
            <Icon className="hidden sm:block" aria-hidden /><span className="tabular-nums">{time}</span>{label}
          </TabsTrigger>
        ))}
      </TabsList>
      <Card className="w-full">
        <CardHeader>
          <CardTitle className="flex items-center justify-between gap-2">滨江园区验收<Badge variant="outline">模拟项目</Badge></CardTitle>
        </CardHeader>
        <CardContent aria-live="polite">
          <TabsContent value="晨报" className="flex flex-col items-start gap-5 leading-6">
            <h3 className="text-lg font-semibold tracking-tight">今天能否如期验收，取决于东门两路视频</h3>
            <BriefRows rows={[
              ['昨天', '园区网络切换完成。3 处门禁、10 路视频复测通过，东门还有 2 路视频延迟。'],
              ['今天', '网络助手正在排查延迟，交付助理同步整理验收材料。上午 11 点复查结果。'],
              ['接下来', '下午 3 点与客户验收。若东门仍未达标，需要你决定是否分批交付。'],
            ]} />
            <Button type="button" onClick={() => advance('决策')}>查看复测结果<ArrowRight data-icon="inline-end" /></Button>
          </TabsContent>
          <TabsContent value="决策" className="flex flex-col items-start gap-5 leading-6">
            <h3 className="text-lg font-semibold tracking-tight">要把今天的验收拆成两批吗？</h3>
            <BriefRows rows={[
              ['复测记录', '东门两路视频延迟仍超标，更换设备要等到明早。其余项目均已达标，客户可以分批验收。'],
              ['助理建议', '今天先验收通过的部分，明天补验东门。这样能按时交付大部分项目，但客户需要签两次字。'],
              ['请你决定', '你设定了规则，凡是调整客户承诺的事项，都必须由你确认。'],
            ]} />
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={() => advance('晚报', 'split')}>分批验收</Button>
              <Button type="button" variant="outline" onClick={() => advance('晚报', 'wait')}>明天一起验收</Button>
            </div>
          </TabsContent>
          <TabsContent value="晚报" className="flex flex-col items-start gap-5 leading-6">
            <EveningReport choice={choice} />
            <Button type="button" variant="outline" onClick={() => advance('决策')}>{choice === 'pending' ? '查看待决事项' : '换个决定试试'}</Button>
          </TabsContent>
        </CardContent>
      </Card>
    </Tabs>
  </section>
}
