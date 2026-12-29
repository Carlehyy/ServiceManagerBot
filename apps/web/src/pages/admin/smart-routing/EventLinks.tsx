import { useState, useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { eventQuery } from '../../../../../smbot/src/smart-routing/eventQuery'
import { Timeline } from './Workbench'
import { listRoutingItems, type RoutingItem } from './smartRoutingApi'

export function EventLinks({ question, navigate }: { question: string; navigate: () => void }) {
  const [rows, setRows] = useState<RoutingItem[]>([])
  const [item, select] = useState('')
  const [attempt, refresh] = useState(0)
  const [failed, fail] = useState(false)
  useEffect(() => {
    const query = eventQuery(question)
    setRows([])
    fail(false)
    if (!query || query.settings) return
    const c = new AbortController()
    Promise.all(query.terms.map((search) => listRoutingItems({ search, tasks: true, page: 1, filter: 'all' }, c.signal)))
      .then((pages) => {
        if (!c.signal.aborted)
          setRows(
            [
              ...new Map(pages.flatMap((p) => p.items.slice(0, Math.ceil(8 / pages.length))).map((r) => [r.id, r])).values(),
            ].slice(0, 8),
          )
      })
      .catch(() => {
        if (!c.signal.aborted) fail(true)
      })
    return () => c.abort()
  }, [question, attempt])
  if (failed)
    return (
      <Button size="sm" variant="ghost" onClick={() => refresh((n) => n + 1)}>
        重试读取关联事项
      </Button>
    )
  return (
    <>
      {rows.map((r) => (
        <div key={r.id} className="flex flex-wrap items-center gap-2 border-t pt-2">
          <span className="text-sm wrap-anywhere">
            {r.title} · {r.agentName} · {r.task?.project || r.source}
          </span>
          <Button variant="outline" size="sm" onClick={() => select(r.id)}>
            {r.hasAttention ? '与我讨论' : '查看经过'}
          </Button>
          {r.task?.submitted && (
            <Button asChild variant="outline" size="sm">
              <a href={'/todo#projects/' + r.task.projectId + '/' + r.task.taskId} onClick={navigate}>
                查看成果
              </a>
            </Button>
          )}
        </div>
      ))}
      {item && <Timeline id={item} close={() => select('')} refresh={() => refresh((n) => n + 1)} navigate={navigate} />}
    </>
  )
}
