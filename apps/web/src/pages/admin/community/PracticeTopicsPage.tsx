import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Alert, AlertAction, AlertDescription } from '@/components/reui/alert'
import { Frame, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel, FieldDescription } from '@/components/ui/field'
import { api } from '@/lib/api'
import { postErrorMessage } from './best-practices/postFormat'

type Schedule = { question: string; questions: string[]; revision: number }
const endpoint = '/api/admin/community/weekly'

export default function PracticeTopicsPage() {
  const [data, setData] = useState<Schedule>()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  function show(next: Schedule) {
    setData(next)
    setText(next.questions.join('\n'))
    setError('')
  }
  useEffect(() => {
    const controller = new AbortController()
    setBusy(true)
    api<Schedule>('GET', endpoint, undefined, { signal: controller.signal })
      .then(show)
      .catch((e) => {
        if (!controller.signal.aborted) setError(postErrorMessage(e, '读取话题失败'))
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false)
      })
    return () => controller.abort()
  }, [retry])
  async function save() {
    if (!data || busy) return
    setBusy(true)
    try {
      const questions = text
        .split('\n')
        .map((q) => q.trim())
        .filter(Boolean)
      show(await api<Schedule>('PUT', endpoint, { revision: data.revision, questions }))
      toast('已更新优秀实践话题')
    } catch (e) {
      setError(postErrorMessage(e, '保存失败，请重试'))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Frame dense className="mx-auto w-full max-w-3xl">
      <FrameHeader className="flex-row items-center justify-between gap-2">
        <FrameTitle>优秀实践 · 本周话题</FrameTitle>
        <Button type="button" disabled={busy || !data || text === data.questions.join('\n')} onClick={() => void save()}>
          保存话题
        </Button>
      </FrameHeader>
      <FramePanel className="flex min-w-0 flex-col gap-4">
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
            <AlertAction>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setRetry((v) => v + 1)}>
                重新加载
              </Button>
            </AlertAction>
          </Alert>
        )}
        {!data && busy && <Skeleton className="h-36 w-full" />}
        {data && (
          <>
            <p className="break-words">当前话题 · {data.question}</p>
            <Field>
              <FieldLabel htmlFor="practice-questions">每周话题</FieldLabel>
              <Textarea id="practice-questions" rows={6} value={text} disabled={busy} onChange={(e) => setText(e.target.value)} />
              <FieldDescription>
                每行一个话题，最多 12 个，每个不超过 100 字。保存后第一行立即生效，每周一零点按服务器时间轮换，最后一项结束后回到第一项。
              </FieldDescription>
            </Field>
          </>
        )}
      </FramePanel>
    </Frame>
  )
}
