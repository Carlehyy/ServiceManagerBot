import { CornerDownRight, Crosshair, GitBranch } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Badge } from '@/components/reui/badge'
import type { DigitalEmployeeConversation as Conversation } from './digitalEmployeeApi'

export function branchRows(all: Conversation[], current: Conversation) {
  const nodes = new Map(all.filter(c => c.agentId === current.agentId).map(c => [c.id, c]))
  const children = new Map<string, Conversation[]>()
  for (const c of nodes.values()) {
    if (!c.parentId) continue
    const list = children.get(c.parentId) ?? []
    list.push(c)
    children.set(c.parentId, list)
  }
  const seen = new Set<string>()
  let root = current
  while (root.parentId && nodes.has(root.parentId) && !seen.has(root.parentId)) {
    seen.add(root.id)
    root = nodes.get(root.parentId)!
  }
  seen.clear()
  const rows: { item: Conversation; depth: number }[] = []
  const stack = [{ item: root, depth: 0 }]
  while (stack.length) {
    const row = stack.pop()!
    if (seen.has(row.item.id)) continue
    seen.add(row.item.id)
    rows.push(row)
    for (const child of (children.get(row.item.id) ?? []).sort((a,b) => b.createdAt - a.createdAt))
      stack.push({ item: child, depth: row.depth + 1 })
  }
  return rows
}

export function EmployeeBranches({ all, current, close, select }: {
  all: Conversation[]; current: Conversation; close: () => void; select: (id: string, message?: string) => void
}) {
  const rows = branchRows(all, current)
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="flex max-h-[80dvh] flex-col overflow-hidden" aria-describedby={undefined}>
      <DialogHeader><DialogTitle>会话分支</DialogTitle></DialogHeader>
      <ol className="flex min-h-0 flex-col gap-2 overflow-auto">
        {rows.map(({ item, depth }) => <li key={item.id} className="flex items-center gap-1" style={{ paddingInlineStart: Math.min(depth, 5) * 12 }}>
          <Button type="button" size="sm" variant={item.id === current.id ? 'secondary' : 'ghost'} aria-current={item.id === current.id || undefined}
            className="min-w-0 flex-1 justify-start" title={item.title} onClick={() => select(item.id)}>
            {depth ? <CornerDownRight /> : <GitBranch />}
            <span className="truncate">{item.title}</span>
          </Button>
          {item.archived && <Badge variant="outline">已归档</Badge>}
          {item.id === current.id && <Badge variant="info-light">当前</Badge>}
          {!!depth && item.parentId && item.forkId && <Button type="button" size="icon-sm" variant="ghost" title="查看分叉点"
            aria-label={'查看分叉点 ' + item.title} onClick={() => select(item.parentId!, item.forkId)}><Crosshair /></Button>}
        </li>)}
      </ol>
      {rows.length === 1 && <p className="text-sm text-muted-foreground">点击消息下方的分支图标，可以从这条消息继续另一段对话。</p>}
    </DialogContent>
  </Dialog>
}
