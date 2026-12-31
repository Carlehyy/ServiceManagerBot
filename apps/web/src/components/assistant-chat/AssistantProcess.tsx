import { useState } from 'react'
import { FileCheck2, ListChecks } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { RunCard, type RunCardStep } from '@/components/uistacks/run-card'
import { ClarifyingQuestion } from '@/components/uistacks/clarifying-question'

// Describe the call, never claim an approved write. The outcome or confirmation lives below.
const tools = new Map(Object.entries({
  deliver_file: '整理交付文件', run_javascript: '运行数据计算', recall_earlier_results: '查阅早前结果',
  message_bot: '准备委派', remember: '整理记忆建议', search_project_members: '查找项目成员',
  list_projects: '查询项目', get_project: '读取项目详情', list_tasks: '查询任务', search_tasks: '查找任务',
  create_project: '准备新项目', create_task: '准备任务草稿', update_task: '核对任务变更',
  read_history: '查阅会话记录', search_history: '搜索会话记录',
}))
function describe(name: string) {
  return tools.get(name) ?? (/^(list|query|read|get|search)_/.test(name) ? '查询业务记录' : '调用已授权工具')
}

export function AssistantProcess({ calls, active, running, pending, paused }: {
  calls: string[]; active?: string; running?: boolean; paused?: boolean; pending?: boolean
}) {
  const steps: RunCardStep[] = calls.map((name, i) => ({ id: String(i), label: describe(name), status: 'done' }))
  if (active) steps.push({ id: String(steps.length), label: describe(active), status: 'running' })
  if (!steps.length) return null
  return <RunCard title={paused ? '已暂停' : running ? active ? describe(active) : '正在整理结果'
    : '执行过程 · ' + steps.length + ' 次调用'} icon={<ListChecks size={20} />}
    overline={pending ? '已准备，等待本人核对' : undefined}
    status={paused ? 'paused' : running ? 'running' : 'done'} steps={steps} defaultOpen={!!running} />
}

const followUps = [
  { id: 'refine', label: '继续修订', text: '请修订上一份文件，保留原文件名。修改要求是' },
  { id: 'summary', label: '提炼摘要', text: '请为上一份文件提炼一段简短的摘要。' },
  { id: 'check', label: '核对数据', text: '请核对上一份文件中的数字，列出需要人工复核的地方。' },
]

export function FileChoices({ choose }: { choose: (text: string) => void }) {
  const [open, setOpen] = useState(false)
  return <div className="flex min-w-0 flex-col items-start gap-2">
    <Button type="button" size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
      <FileCheck2 />{open ? '收起选项' : '继续处理文件'}
    </Button>
    {open && <ClarifyingQuestion question="接下来想怎么处理？" options={followUps} allowOther
      value={null} hint="选择后填入草稿，确认后再发送" otherPlaceholder="输入其他要求"
      onValueChange={answer => {
        if (!answer) return
        const text = 'text' in answer ? answer.text : followUps.find(item => item.id === answer.optionId)?.text
        if (text) { setOpen(false); choose(text) }
      }} />}
  </div>
}
