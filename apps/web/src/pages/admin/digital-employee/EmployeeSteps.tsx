import { ChevronDown, FileDiff, ListChecks } from 'lucide-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import type { DigitalEmployeeMessage } from './digitalEmployeeApi'

export const stepVerbs: Record<string, string> = {
  read: '读取', edit: '编辑', delete: '删除', move: '移动', search: '搜索', execute: '执行命令',
  fetch: '获取资源', think: '分析', switch_mode: '切换模式', other: '调用工具',
}

export function EmployeeSteps({ message }: { message: DigitalEmployeeMessage }) {
  if (!message.steps?.length) return null
  return <Collapsible className="min-w-0 max-w-full">
    <CollapsibleTrigger asChild>
      <Button type="button" variant="ghost" size="xs" className="group"><ListChecks />执行过程 · {message.steps.length} 步
        <ChevronDown className="group-data-[state=open]:rotate-180" /></Button>
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ol className="flex max-h-[45dvh] flex-col gap-2 overflow-auto py-2">
        {message.steps.map(({ kind, files, status, changes }, i) => <li key={i} className="flex flex-col gap-2 text-xs"><div className="flex items-start gap-2">
          <span className="tabular-nums text-muted-foreground">{i + 1}.</span>
          <span className="min-w-0 flex-1 wrap-anywhere">{stepVerbs[kind] ?? '调用工具'} {files.join('、')}</span>
          {status === 'completed' ? <Badge variant="success-light">已完成</Badge>
            : status === 'failed' ? <Badge variant="destructive-light">失败</Badge>
            : message.status === 'running' && status ? <Badge variant="info-light">{status === 'pending' ? '待执行' : '执行中'}</Badge>
            : <span className="text-muted-foreground">未报告结果</span>}
          </div>
          {changes?.map((item, n) => <Collapsible key={n}>
            <CollapsibleTrigger asChild>
              <Button type="button" className="max-w-full" size="xs" variant="outline">
                <FileDiff /><span className="truncate">{item.name}</span>查看差异
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <pre className="mt-1 max-w-full overflow-x-auto bg-muted py-1 font-mono leading-5">
                {item.patch.split('\n').map((line, j) => <span key={j} className={
                  line.startsWith('+') ? 'block min-w-max bg-success/15' :
                  line.startsWith('-') ? 'block min-w-max bg-destructive/15' :
                  line.startsWith('@@') ? 'block min-w-max text-muted-foreground' : 'block min-w-max'
                }>{line || ' '}</span>)}
              </pre>
              {item.truncated && <span className="text-muted-foreground">仅显示部分差异</span>}
            </CollapsibleContent>
          </Collapsible>)}
        </li>)}
      </ol>
    </CollapsibleContent>
  </Collapsible>
}
