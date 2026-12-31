import { useState } from 'react'
import { AlarmClock, ChartColumn, ChevronDown, ListChecks, Mail, NotebookPen } from 'lucide-react'
import { StarterCards } from '@/components/uistacks/starter-cards'
import { Suggestions } from '@/components/uistacks/suggestions'
import { Button } from '@/components/ui/button'
import { AssistantCat } from '../assistant-cat'

export function AssistantWelcome({ full, name, file, delegate, busy, choose }: {
  full: boolean; name?: string; file: boolean; delegate: boolean; busy: boolean
  choose: (text: string) => void
}) {
  const [more, setMore] = useState(false)
  const items = [
    { id: 'meeting', icon: <NotebookPen />, prompt: delegate && !file ? '委派合适的助手整理会议待办' : '帮我整理这段会议记录，列出待办事项' },
    { id: file ? 'report' : 'tasks', icon: <ListChecks />, prompt: file ? '根据以下工作内容写一份周报' : '列出我负责的逾期任务，按截止日期排序' },
    { id: 'mail', icon: <Mail />, prompt: '帮我起草一封客户回访邮件' },
    { id: 'csv', icon: <ChartColumn />, prompt: '分析这份 CSV，找出需要关注的数据' },
    { id: 'remind', icon: <AlarmClock />, prompt: '提醒我' },
  ]
  const visible = full ? 4 : 3
  return <div className={'flex w-full min-w-0 flex-col gap-4 ' + (full ? 'max-w-2xl items-center self-center' : 'py-3')}>
    <div className={'flex flex-col gap-1 ' + (full ? 'items-center text-center' : 'px-2')}>
      {full && <AssistantCat portrait />}
      {name && <span className="text-sm wrap-anywhere text-muted-foreground">你好，{name}</span>}
      <h3 className={full ? 'text-2xl font-semibold tracking-tight' : 'text-lg font-semibold tracking-tight'}>今天想处理什么？</h3>
    </div>
    <div className="flex w-full min-w-0 flex-col gap-1">
      <StarterCards items={items.slice(0, visible)} layout={full ? 'card' : 'row'} disabled={busy}
        onSelect={item => choose(item.prompt + (item.id === 'tasks' ? '' : '：'))} />
      {more && !busy && <Suggestions variant="list" items={items.slice(visible).map(item => ({ label: item.prompt, icon: item.icon }))}
        onSelect={label => choose(label + '：')} />}
      <Button type="button" variant="ghost" size="sm" className="self-center text-muted-foreground" aria-expanded={more}
        disabled={busy} onClick={() => setMore(!more)}>{more ? '收起建议' : '更多建议'}<ChevronDown className={more ? 'rotate-180' : ''} /></Button>
    </div>
  </div>
}
