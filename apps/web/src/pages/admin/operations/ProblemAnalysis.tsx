import { useEffect, useId, useRef, useState } from 'react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Field, FieldLabel, FieldDescription } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Separator } from '@/components/ui/separator'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { root, time } from './shared'
import type {
  GroupStats,
  Insight,
  ProblemDetail,
  ProblemResponse,
} from '../../../../../smbot/src/operations/contract'

export const percent = (n: number | null) => (n === null ? '无分母' : (n * 100).toFixed(1) + '%')
function WindowStats({ label, row }: { label: string; row: GroupStats }) {
  return (
    <div className="grid min-w-0 gap-1 tabular-nums">
      <h5 className="font-medium">
        {label} · {row.people} 人
      </h5>
      <p>
        发现 {row.f} / {row.k} 个可判任务 · {percent(row.rate)}
      </p>
      <p className="text-muted-foreground">
        共 {row.n} 项，未知 {row.unknown} 项，覆盖 {percent(row.coverage)}
      </p>
      {row.n > 0 && (
        <p className="text-muted-foreground">
          含未知的比例范围 {percent(row.low)} 至 {percent(row.high)}
        </p>
      )}
      <p className="text-muted-foreground">
        返工 {percent(row.rework)} · P90 耗时 {row.p90 ? Math.round(row.p90 / 1000) + ' 秒' : '暂无'}
      </p>
    </div>
  )
}
export function Effect({ data }: { data: NonNullable<ProblemDetail['effect']> }) {
  const { before, after, interval, reasons } = data
  return (
    <div className="grid gap-3">
      <h4 className="font-semibold tracking-tight">改前改后各 7 天 · {time(data.end)} 结束</h4>
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        <WindowStats label="改前" row={before} />
        <WindowStats label="改后" row={after} />
      </div>
      {data.excluded > 0 && <p>已排除 {data.excluded} 项跨期重试或窗口外任务</p>}
      {interval && (
        <p className="tabular-nums">
          按基线构成调整后降低 {(interval.delta * 100).toFixed(1)} 个百分点，按成员重采样的 95% 区间为{' '}
          {percent(interval.lo)} 至 {percent(interval.hi)}。同期变化仍可能影响结果。
        </p>
      )}
      {data.regression && (
        <p>
          隔离回归{data.regression} · {data.artifact}
        </p>
      )}
      {reasons.length > 0 ? (
        <Alert variant="warning">
          <AlertTitle>暂不能确认效果</AlertTitle>
          <AlertDescription>{reasons.join('。')}。</AlertDescription>
        </Alert>
      ) : (
        <p>{data.verified ? '管理员已确认效果。持续监测同类复发。' : '满足观察标准，请结合回归记录确认。'}</p>
      )}
    </div>
  )
}

type Props = { item: Insight; days: number; inspect: (id: string) => void; reload: () => void; busy: boolean }
export function ProblemAnalysis({ item: i, days, inspect, reload, busy }: Props) {
  const [data, setData] = useState<ProblemDetail>()
  const [fault, setFault] = useState('')
  const [page, setPage] = useState(0)
  const [retry, refresh] = useState(0)
  const [pending, setPending] = useState('')
  const [book, setBook] = useState('')
  const cancel = useRef<AbortController | null>(null)
  const base = { days, id: i.id, revision: i.revision }
  const disabled = busy || !!pending
  useEffect(() => {
    const controller = new AbortController()
    setData(undefined)
    setFault('')
    api<ProblemResponse>(
      'POST',
      root + '/problems',
      { ...base, action: '查看', page },
      { signal: controller.signal },
    )
      .then((r) => {
        if (!controller.signal.aborted) setData(r.detail)
      })
      .catch((e) => {
        if (!controller.signal.aborted) setFault((e as Error).message)
      })
    return () => controller.abort()
  }, [i.id, i.revision, days, page, retry])
  useEffect(() => () => cancel.current?.abort(), [])
  async function send(action: string, values: Record<string, string> = {}, copy = false) {
    if (disabled) return
    const request = (cancel.current = new AbortController())
    setPending(action)
    try {
      const r = await api<ProblemResponse>(
        'POST',
        root + '/problems',
        { ...base, action, ...values },
        { signal: request.signal },
      )
      if (request.signal.aborted) return
      if (r.instruction) {
        setBook(r.instruction)
        if (copy) {
          try {
            await navigator.clipboard.writeText(r.instruction)
            toast.success('已复制最新任务书')
          } catch {
            toast('请在下方手动复制任务书')
          }
        }
      } else {
        setBook('')
        toast.success('已更新复核记录')
        window.dispatchEvent(new Event('operations-changed'))
        reload()
      }
    } catch (error) {
      if (!request.signal.aborted) {
        setBook('')
        setFault((error as Error).message)
      }
    } finally {
      if (!request.signal.aborted) setPending('')
    }
  }
  if (fault)
    return (
      <Alert variant="destructive">
        <AlertTitle>需要重新核对</AlertTitle>
        <AlertDescription>{fault}</AlertDescription>
        <AlertAction>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              reload()
              refresh((n) => n + 1)
            }}
          >
            重试
          </Button>
        </AlertAction>
      </Alert>
    )
  if (!data)
    return (
      <div role="status" aria-label="加载诊断" className="grid gap-2">
        <Skeleton className="h-5 w-1/2" />
        <Skeleton className="h-16 w-full" />
      </div>
    )
  const { diagnosis: d, effect } = data
  const f = d.distribution
  const canAct = data.complete && !disabled
  const exportAction = i.accepted ? '任务书' : '方案'
  return (
    <div className="grid min-w-0 gap-4 text-sm">
      {(i.accepted || i.state === '待决定') && (
        <div className="grid min-w-0 gap-3">
          <h4 className="font-semibold tracking-tight">
            Codex {i.accepted && (d.repairable || data.proof) ? '修复' : '调查'}任务书
          </h4>
          {data.proof && <p>已登记隔离复现 · {data.proof}</p>}
          {!i.accepted && (
            <p className="text-muted-foreground">可直接交给 Codex 隔离复现。复制不影响采纳状态。</p>
          )}
          {i.accepted && !d.repairable && !data.proof && (
            <p className="text-muted-foreground">
              先定位失效环节。核实合成复现后，登记测试提交号即可生成修复任务书。
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" disabled={!canAct} onClick={() => send(exportAction, {}, true)}>
              {pending === exportAction && <Spinner data-icon="inline-start" />}复制给 Codex
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!canAct}
              onClick={() => (book ? setBook('') : send(exportAction))}
            >
              {book ? '收起任务书' : '预览任务书'}
            </Button>
          </div>
          {book && (
            <Textarea
              readOnly
              value={book}
              aria-label="Codex 任务书"
              className="min-h-64"
              onFocus={(e) => e.currentTarget.select()}
            />
          )}
          {i.accepted && !d.repairable && !data.proof && (
            <ArtifactField canAct={canAct} send={send} regression={false} />
          )}
        </div>
      )}
      <Separator />
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="font-semibold tracking-tight">根因分析</h4>
          <Badge variant="outline">{d.strength}</Badge>
          <span className="text-xs text-muted-foreground">
            独立发现 {d.independent} 项 · 涉及 {d.days} 天 · {d.environmentCount} 个执行环境
          </span>
        </div>
        <p>有同环境对照的发现 {d.matched}/{f.f}，同环境独立对照 {d.matchedControls} 项。以下假设需要复现验证。</p>
        <p>{d.hypothesis}</p>
        {d.conditions.map((c) => (
          <p key={c.name} className="tabular-nums">
            <span className="font-medium">{c.name}</span> · 发现组 {c.supporting}/{f.f}，
            {i.controls ? '对照组 ' + c.counter + '/' + i.controls : '暂无对照'}。{c.unexplained}{' '}
            项发现不满足这个条件。
          </p>
        ))}
        {d.environmentCount > 1 && (
          <p className="text-muted-foreground">
            按环境分列发现 / 对照 / 未知　
            {d.environments
              .map((e, index) => '组 ' + (index + 1) + ' · ' + e.cases + '/' + e.controls + '/' + e.unknown)
              .join('，')}
            {d.environmentCount > 8 ? '（仅列前 8 组）' : ''}
          </p>
        )}
        <p>
          <span className="font-medium">另一种解释　</span>
          {d.alternative}
        </p>
        {d.missing.length > 0 && <p className="text-muted-foreground">{d.missing.join('。')}。</p>}
        <p>
          <span className="font-medium">区分实验　</span>
          {d.strongest?.probe}
          {d.experiment}
        </p>
        {data.related.map((r) => (
          <p key={r.id} className="text-muted-foreground">
            同类线索 · {r.source} {r.count} 项 · {r.id}，按来源分别计量。
          </p>
        ))}
      </div>
      <div className="grid min-w-0 gap-2">
        <h4 className="font-semibold tracking-tight">逐项证据 · {f.n} 项</h4>
        {d.strongest && (
          <p className="text-muted-foreground">反例指同样满足「{d.strongest.name}」的对照任务。</p>
        )}
        {data.evidence.map((e) => (
          <div key={e.key} className="flex min-w-0 flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => inspect(e.key)}>
              {e.role} · {time(e.at)}
            </Button>
            <span className="text-xs text-muted-foreground">{e.facts.join(' · ') || '查看原始依据'}</span>
            {e.role === '发现' && !i.since && f.f > 1 && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={!canAct}
                onClick={() => send('拆出', { key: e.key })}
              >
                不同根因，拆出
              </Button>
            )}
          </div>
        ))}
        {data.pages > 1 && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!page || disabled}
              onClick={() => setPage(page - 1)}
            >
              上一页
            </Button>
            <span className="tabular-nums">
              {page + 1} / {data.pages}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={page + 1 >= data.pages || disabled}
              onClick={() => setPage(page + 1)}
            >
              下一页
            </Button>
          </div>
        )}
        {!!data.excluded && !i.since && (
          <Button
            className="justify-self-start"
            type="button"
            size="sm"
            variant="outline"
            disabled={!canAct}
            onClick={() => send('撤销拆出')}
          >
            撤销拆出（{data.excluded}）
          </Button>
        )}
      </div>
      {!data.complete && (
        <Alert variant="warning">
          <AlertTitle>来源尚未核对完整</AlertTitle>
          <AlertDescription>待后台重新核对后可导出任务书和登记验证。</AlertDescription>
        </Alert>
      )}
      {effect && (
        <>
          <Separator />
          <Effect data={effect} />
          {i.state !== '版本已撤回' && <ArtifactField canAct={canAct} send={send} regression />}
          {!effect.verified && !effect.reasons.length && (
            <Button type="button" disabled={!canAct} onClick={() => send('验证通过')}>
              确认验证通过
            </Button>
          )}
        </>
      )}
      {data.releases?.map((v) => (
        <p key={v.since} className="text-muted-foreground">
          历史版本 {v.version} · {time(v.since)} · {v.regression ? '回归' + v.regression : '未登记回归'}
        </p>
      ))}
    </div>
  )
}

function ArtifactField({
  regression,
  canAct,
  send,
}: {
  regression: boolean
  canAct: boolean
  send: (action: string, values: Record<string, string>) => Promise<void>
}) {
  const id = useId()
  const [artifact, setArtifact] = useState('')
  const valid = /^[a-f0-9]{7,40}$/.test(artifact)
  return (
    <Field>
      <FieldLabel htmlFor={id}>{regression ? '隔离回归测试提交号' : '隔离复现测试提交号'}</FieldLabel>
      <Input
        id={id}
        autoComplete="off"
        value={artifact}
        maxLength={40}
        onChange={(e) => setArtifact(e.target.value.trim().toLowerCase())}
        placeholder="7 至 40 位 Git 提交号"
      />
      <FieldDescription>
        {regression
          ? '通过表示已核对旧版失败、新版修复、正常路径和反例通过。'
          : '只登记已复现且定位到具体失效契约的测试。'}
      </FieldDescription>
      <div className="flex flex-wrap items-center gap-2">
        {regression ? (
          ['通过', '失败'].map((result) => (
            <Button
              type="button"
              variant="outline"
              key={result}
              disabled={!valid || !canAct}
              onClick={() => send('回归', { artifact, result })}
            >
              回归{result}
            </Button>
          ))
        ) : (
          <Button
            type="button"
            variant="outline"
            disabled={!valid || !canAct}
            onClick={() => send('复现', { artifact })}
          >
            登记复现
          </Button>
        )}
      </div>
    </Field>
  )
}
