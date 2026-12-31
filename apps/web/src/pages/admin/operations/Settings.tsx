import { useState, useEffect, useRef } from 'react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Spinner } from '@/components/spinner'
import { SectionHead } from '@/components/layout'
import { Diagnosis } from './Review'
import { groupBudget } from '../../../../../smbot/src/operations/contract'
import { Choice, root, time, type Finding, type Overview, type Save } from './shared'

type Trial = { model: string; result: Finding; used: number }
export function Settings({
  data,
  save,
  busy,
  reload,
}: {
  data: Overview
  save: Save
  busy: boolean
  reload: () => void
}) {
  const a = data.analysis
  const samples = data.samples.filter((r) => !r.concealed)
  const [revision] = useState(a.revision)
  const stale = revision !== a.revision
  const [limit, setLimit] = useState(String(a.limit))
  const [state, setState] = useState(a.paused ? '暂停' : '自动')
  const [model, setModel] = useState(a.selection ?? 'none')
  const [key, setKey] = useState(samples[0]?.key ?? '')
  const [trial, setTrial] = useState<Trial>()
  const [error, setError] = useState('')
  const [running, setRunning] = useState(false)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => () => controller.current?.abort(), [])
  const current = a.choices.find((m) => m.id === model)
  const [method, setMethod] = useState(a.semantic ? '脱敏语义' : '分类分析')
  const [groups, setGroups] = useState(a.groups ? '启用脱敏组分析' : '仅本地分组')
  const [history, setHistory] = useState('new')
  const semantic = current?.scope === 'signals' && method === '脱敏语义'
  const reserve = current?.scope === 'private' || (semantic && groups === '启用脱敏组分析')
  const full = a.used >= a.limit || a.automation.singleUsed >= a.automation.singleLimit
  const eligible = samples.filter((r) => r.eligible).map((r) => r.key)
  const labelled = samples.filter((s) => s.quality && !s.requested && s.verdict).map((s) => s.key)
  const recheck =
    semantic && history === 'labelled' && labelled.length
      ? labelled
      : semantic && history === 'all' && eligible.length
        ? eligible
        : undefined
  const missing = model !== 'none' && !current
  const selected = samples.find((r) => r.key === key)
  function clear() {
    controller.current?.abort()
    setRunning(false)
    setTrial(undefined)
    setError('')
  }
  async function evaluate() {
    if (!current || !selected || running) return
    clear()
    const request = (controller.current = new AbortController())
    setRunning(true)
    try {
      const answer = await api<Trial>(
        'POST',
        root + '/trial',
        { model, key, revision, semantic },
        { signal: request.signal },
      )
      if (!request.signal.aborted) setTrial(answer)
    } catch (err) {
      if (!request.signal.aborted) setError((err as Error).message)
    } finally {
      if (!request.signal.aborted) {
        setRunning(false)
        reload()
      }
    }
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle>运行分析设置</DialogTitle>
        <DialogDescription>
          选择已有模型，运行分析单独计量。今日已用 {a.used}/{a.limit} 次。
        </DialogDescription>
      </DialogHeader>
      {stale && (
        <Alert variant="warning">
          <AlertTitle>设置已更新</AlertTitle>
          <AlertDescription>请关闭后重新打开，核对最新设置。</AlertDescription>
        </Alert>
      )}
      <Choice
        visible
        label="分析模型"
        value={model}
        options={[
          { value: 'none', label: '仅规则检查' },
          ...(missing ? [{ value: model, label: '原模型已不可用' }] : []),
          ...a.choices.map((m) => ({ value: m.id, label: m.label })),
        ]}
        change={(v) => {
          clear()
          setModel(v)
          setGroups(v === a.selection && a.groups ? '启用脱敏组分析' : '仅本地分组')
          setMethod(v === a.selection && a.semantic ? '脱敏语义' : '分类分析')
          setHistory('new')
        }}
      />
      {(a.catalogError || missing) && (
        <Alert variant="warning">
          <AlertTitle>{missing ? '请重新选择模型' : '暂时无法读取平台模型'}</AlertTitle>
          <AlertDescription>请检查平台生成服务或热点话题的模型配置。</AlertDescription>
        </Alert>
      )}
      {current?.scope === 'signals' && (
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <Choice
            visible
            label="分析方式"
            value={method}
            options={['分类分析', '脱敏语义']}
            change={(v) => {
              clear()
              setMethod(v)
              setGroups('仅本地分组')
              setHistory('new')
            }}
          />
          {semantic && (
            <Choice
              visible
              label="跨案例分析"
              value={groups}
              change={setGroups}
              options={['仅本地分组', '启用脱敏组分析']}
            />
          )}
          {semantic && (eligible.length > 0 || labelled.length > 0) && (
            <Choice
              visible
              label="历史案例"
              value={history}
              options={[
                { value: 'new', label: '不追加重评' },
                ...(eligible.length
                  ? [{ value: 'all', label: '重评近 ' + data.days + ' 天可用的 ' + eligible.length + ' 条' }]
                  : []),
                ...(labelled.length
                  ? [{ value: 'labelled', label: '重评评估样本 ' + labelled.length + ' 条' }]
                  : []),
              ]}
              change={setHistory}
            />
          )}
        </div>
      )}
      <p className="text-sm text-muted-foreground">
        {semantic
          ? '向所选公网模型发送脱敏后的问答、必要前文和执行证据。重评计入每日额度，包含尚未人工复核的事项，保留原有关联。评估样本不发送标注，不改变人工复核状态。'
          : current?.scope === 'signals'
            ? '复用平台模型，仅向模型服务商发送本地提取的固定分类和状态。原文、备注和身份信息留在本地，具体原因需对照原文核实。'
            : current?.scope === 'private'
              ? '使用已配置的私有服务，发送经遮盖和限长的对话、执行证据与候选事项。'
              : a.choices.length
                ? '不调用模型，保留本地规则和人工复核。'
                : '暂无可选模型。已保存的平台模型会在这里显示。'}
      </p>
      {semantic && groups === '启用脱敏组分析' && (
        <p className="text-sm text-muted-foreground">
          向所选模型发送最多 8 个案例的脱敏摘要，可能涉及多位成员。每轮最多 1 次，计入每日额度。
        </p>
      )}
      {!a.choices.some((m) => m.scope === 'signals') && (
        <a className="text-sm text-primary hover:underline" href="/admin/team/hot-topics">
          前往热点话题配置平台模型
        </a>
      )}
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        {current && (
          <Choice visible label="定时分析" value={state} options={['自动', '暂停']} change={setState} />
        )}
        <Field>
          <FieldLabel htmlFor="ops-limit">每日调用上限</FieldLabel>
          <Input
            id="ops-limit"
            type="number"
            min={1}
            max={500}
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
        </Field>
      </div>
      <p className="text-sm text-muted-foreground">
        {reserve && Number.isInteger(Number(limit)) && Number(limit) > 0 && Number(limit) <= 500 && (
          <span className="block">
            每日单案 {Number(limit) - groupBudget(Number(limit))} 次 · 跨案例专用 {groupBudget(Number(limit))}{' '}
            次
          </span>
        )}
        {a.automation.groupLimit > 0 && (
          <span className="block">
            今日单案已用 {a.automation.singleUsed} 次 · 跨案例已用 {a.automation.groupUsed} 次 · 最近综合成功{' '}
            {time(a.automation.lastGroup)}
          </span>
        )}
        最近单案成功 {time(a.last)} · 队列 {a.pending} · 失败 {a.failed} · 已停止重试 {a.skipped}
      </p>
      <Button
        type="button"
        disabled={
          stale ||
          busy ||
          running ||
          missing ||
          !Number.isInteger(Number(limit)) ||
          Number(limit) < 1 ||
          Number(limit) > 500
        }
        onClick={() =>
          save({
            action: '设置',
            revision,
            model: current?.id ?? null,
            semantic,
            groups: semantic && groups === '启用脱敏组分析',
            recheck,
            benchmark: recheck && history === 'labelled' ? true : undefined,
            includePending: recheck ? true : undefined,
            limit: Number(limit),
            paused: state === '暂停',
          })
        }
      >
        {busy && <Spinner data-icon="inline-start" />}保存设置
      </Button>
      {current && (
        <>
          <Separator />
          <SectionHead
            title="案例试分析"
            desc={
              samples.length
                ? '用所选模型试跑一次，计入今日额度，不保存判断或修改事项。'
                : data.samples.length
                  ? '问答均已遮盖，无法试分析。'
                  : '所选时间内暂无案例。采集到新任务后可在这里试分析。'
            }
          />
          {samples.length > 0 && (
            <>
              <Choice
                visible
                label="试分析案例"
                value={key}
                options={samples.map((r, i) => ({
                  value: r.key,
                  label: i + 1 + ' · ' + r.source + ' · ' + time(r.at) + ' · ' + r.status,
                }))}
                change={(v) => {
                  clear()
                  setKey(v)
                }}
              />
              <Button
                type="button"
                variant="outline"
                onClick={evaluate}
                disabled={stale || busy || a.busy || running || !selected || full}
              >
                {running && <Spinner data-icon="inline-start" />}
                {running ? '正在试分析' : a.busy ? '其他分析进行中' : full ? '今日单案额度已用完' : '试分析'}
              </Button>
              {error && (
                <Alert variant="warning">
                  <AlertTitle>试分析未完成</AlertTitle>
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              {trial && selected && (
                <div className="grid min-w-0 gap-3" role="status">
                  <SectionHead
                    title={trial.result.verdict + ' · ' + trial.result.title}
                    desc={trial.model + ' · 仅本次预览'}
                  />
                  <Diagnosis finding={trial.result} ai />
                </div>
              )}
            </>
          )}
        </>
      )}
    </>
  )
}
