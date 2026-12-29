import { LabelEditor } from './Quality'
import { useState } from 'react'
import { ArrowLeft } from 'lucide-react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/spinner'
import { SectionHead } from '@/components/layout'
import {
  Choice,
  verdictLabel,
  Status,
  time,
  type CaseRef,
  type Detail,
  type Original,
  type Issue,
  type Finding,
  type Save,
} from './shared'

const refs = { question: '用户要求', answer: '回复或处理结果', receipt: '执行回执', steps: '执行记录' }
function Lines({ items }: { items: [string, string][] }) {
  return (
    <dl className="grid min-w-0 gap-3 text-sm">
      {items.map(([label, value]) => (
        <div key={label} className="grid min-w-0 gap-1 sm:grid-cols-[6rem_minmax(0,1fr)]">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="whitespace-pre-wrap [overflow-wrap:anywhere]">{value}</dd>
        </div>
      ))}
    </dl>
  )
}
export function Diagnosis({ finding: d, ai }: { finding: Finding; ai: boolean }) {
  return (
    <>
      <SectionHead
        title={
          ai
            ? 'AI 研判 · ' + verdictLabel(d.verdict)
            : d.verdict === '待核实'
              ? '待核实线索'
              : '规则核验 · ' + verdictLabel(d.verdict)
        }
        action={<Badge variant="outline">{d.category}</Badge>}
      />
      <Lines
        items={[
          ['任务目标', d.goal],
          ['观察结果', d.result],
          ['依据', d.refs.map((k) => refs[k]).join('、')],
          ['可能原因', d.cause],
          ['其他解释', d.alternative],
          ['还需核实', d.missing],
          ['优化建议', d.suggestion],
          ['验证条件', d.test],
        ]}
      />
    </>
  )
}
function Note({ label, note, set }: { label: string; note: string; set: (value: string) => void }) {
  return (
    <Field>
      <FieldLabel htmlFor="ops-note">{label}</FieldLabel>
      <Textarea id="ops-note" value={note} maxLength={500} onChange={(e) => set(e.target.value)} />
    </Field>
  )
}
export function Evidence({
  data,
  back,
  mark,
  save,
  busy,
}: {
  data: Original
  back?: () => void
  mark?: string
  save: Save
  busy: boolean
}) {
  const [note, set] = useState('')
  return (
    <>
      <DialogHeader>
        <DialogTitle>原始案例</DialogTitle>
        <DialogDescription>
          {data.source} · {time(data.at)} · {data.status}
          {data.aiModel && ' · ' + data.aiModel}
          {data.mode && ' · ' + data.mode}
          {data.analysisVersion && ' · ' + data.analysisVersion}
        </DialogDescription>
      </DialogHeader>
      {back && (
        <div>
          <Button type="button" variant="outline" onClick={back}>
            <ArrowLeft aria-hidden />
            返回事项
          </Button>
        </div>
      )}
      <Lines
        items={Object.entries(refs).map(([k, label]) => [
          label,
          data.evidence[k as keyof typeof refs] || '未采集',
        ])}
      />
      {!!data.attempts?.length && (
        <Lines
          items={[
            [
              '本轮调用',
              data.attempts.length +
                ' 次 · ' +
                data.attempts
                  .map((a) => a.status + (a.ms !== undefined ? ' ' + (a.ms / 1000).toFixed(1) + ' 秒' : ''))
                  .join('、'),
            ],
          ]}
        />
      )}
      {data.analysis && (
        <>
          <Separator />
          {data.previous && (
            <Lines
              items={[
                [
                  '上次判断',
                  [
                    data.previous.mode,
                    verdictLabel(data.previous.verdict),
                    data.previous.model,
                    data.previous.version,
                  ]
                    .filter(Boolean)
                    .join(' · '),
                ],
              ]}
            />
          )}
          {data.modelVerdict && <Lines items={[['模型判断', verdictLabel(data.modelVerdict)]]} />}
          {!!data.checks?.length && <Lines items={[['核对记录', data.checks.join('\n')]]} />}
          <Diagnosis finding={data.analysis} ai={data.ai} />
        </>
      )}
      {!!data.indicators?.length && <Lines items={[['需求与线索', data.indicators.join('、')]]} />}
      {data.reference && (
        <>
          <Separator />
          <LabelEditor key={data.reference.revision} data={data} save={save} busy={busy} />
        </>
      )}
      {mark && (
        <>
          <Separator />
          <Note label="补充遗漏的问题" note={note} set={set} />
          <Button
            type="button"
            disabled={!note.trim() || busy}
            onClick={() => save({ action: '标记', key: mark, note })}
          >
            创建改进事项
          </Button>
        </>
      )}
    </>
  )
}
const sampleLabel = (r: CaseRef) => time(r.at) + ' · ' + r.status + (r.positive ? ' · 符合预期' : '')
export function Review({
  detail: d,
  issues,
  inspect,
  save,
  busy,
}: {
  detail: Detail
  issues: Issue[]
  inspect: (k: string) => void
  save: Save
  busy: boolean
}) {
  const { stats, change } = d
  const [note, setNote] = useState(''),
    [version, setVersion] = useState(''),
    [expected, setExpected] = useState('')
  const [pick, setPick] = useState(d.primary)
  const targets = issues.filter(
    (i) => i.source === d.source && d.id !== i.id && ['待复核', '已确认'].includes(i.state),
  )
  const [target, setTarget] = useState(targets[0]?.id ?? '')
  const [feedback, setFeedback] = useState(d.feedback ?? 'none')
  const actions = [
    ...(['待复核', '误报', '疑似复发', '重评未复现'].includes(d.state) ? ['确认'] : []),
    ...(['已确认', '待验证', '疑似复发'].includes(d.state) ? ['登记改动'] : []),
    ...(d.state === '待验证'
      ? ['回归通过', '回归失败', ...(change?.passed && stats.observed && !stats.failed ? ['验证通过'] : [])]
      : []),
    '纠正',
    ...(d.state !== '误报' ? ['误报'] : []),
    ...(!change && d.state !== '误报' && targets.length ? ['合并'] : []),
    ...(d.rows.filter((r) => !r.positive).length > 1 ? ['拆分'] : []),
    ...(change &&
    ['待验证', '已验证', '疑似复发'].includes(d.state) &&
    [...d.rows, ...d.available].some((r) => r.at > change.at)
      ? ['符合预期', '复发']
      : []),
    ...(d.options.length ? ['关联反馈'] : []),
  ]
  const [action, setAction] = useState(actions.includes('验证通过') ? '验证通过' : actions[0]!)
  const compare = action === '符合预期' || action === '复发'
  const candidates = compare
    ? [...d.available, ...d.rows].filter((r) => r.at > change!.at)
    : d.rows.filter((r) => !r.positive)
  const key = candidates.find((r) => r.key === pick)?.key ?? candidates[0]?.key
  const merge = action === '合并',
    link = action === '关联反馈',
    register = action === '登记改动'
  const selected = targets.find((t) => t.id === target)
  const submit = () => {
    const command = { id: d.id, revision: d.revision, action }
    return save({
      ...command,
      ...(merge
        ? { target, targetRevision: selected?.revision }
        : link
          ? { feedback: feedback === 'none' ? null : feedback }
          : { note, ...(register ? { version, expected } : compare || action === '拆分' ? { key } : {}) }),
    })
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle className="[overflow-wrap:anywhere]">
          {d.correction?.slice(0, 80) ?? d.analysis?.title ?? '来源更新，需复核'}
        </DialogTitle>
        <DialogDescription>
          {d.source} · {d.rows.length} 个案例 · {d.state}
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap items-center gap-2">
        <Status value={d.state} />
        <Button type="button" size="sm" variant="outline" onClick={() => inspect(d.primary)}>
          查看依据原文
        </Button>
      </div>
      {d.state === '重评未复现' && (
        <p className="text-sm text-muted-foreground">此处保留原告警。最新判断见依据原文。</p>
      )}
      {d.correction && <Lines items={[['人工纠正', d.correction]]} />}
      {change && (
        <>
          <SectionHead
            title="改动与验证"
            desc={
              time(change.at) +
              ' 登记 · ' +
              (change.passed === undefined ? '未记录回归' : change.passed ? '回归已通过' : '回归未通过')
            }
          />
          <Lines
            items={[
              ['版本', change.version],
              ['已做改动', change.description],
              ['预期', change.expected],
              ['改动前', stats.before + ' 个问题样本'],
              [
                '改动后',
                stats.observed
                  ? '同类样本 ' +
                    stats.observed +
                    ' 个，符合预期 ' +
                    stats.passed +
                    ' 个，疑似复发 ' +
                    stats.failed +
                    ' 个'
                  : '等待同类线上样本',
              ],
            ]}
          />
          <Separator />
        </>
      )}
      {d.analysis && <Diagnosis finding={d.analysis} ai={d.ai} />}
      <Separator />
      <SectionHead title="关联案例" desc="按来源复核原文。相同任务的多次尝试只计一次影响。" />
      <div className="flex flex-wrap gap-2">
        {d.rows.map((r, i) => (
          <Button type="button" key={r.key} variant="outline" size="sm" onClick={() => inspect(r.key)}>
            {i + 1} · {sampleLabel(r)}
          </Button>
        ))}
      </div>
      {d.feedback && (
        <p className="text-sm [overflow-wrap:anywhere]">
          反馈 · {d.options.find((o) => o.id === d.feedback)?.label}
        </p>
      )}
      <Separator />
      <SectionHead title="复核与跟进" />
      <Choice
        label="操作"
        visible
        value={action}
        change={(v) => {
          setAction(v)
          setNote('')
        }}
        options={actions}
      />
      {register && (
        <>
          <Field>
            <FieldLabel htmlFor="ops-version">生效版本</FieldLabel>
            <Input
              id="ops-version"
              value={version}
              maxLength={80}
              onChange={(e) => setVersion(e.target.value)}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="ops-expected">预期结果</FieldLabel>
            <Textarea
              id="ops-expected"
              value={expected}
              maxLength={500}
              onChange={(e) => setExpected(e.target.value)}
            />
          </Field>
        </>
      )}
      {merge && (
        <Choice
          visible
          label="合并到"
          value={target}
          change={setTarget}
          options={targets.map((t) => ({ label: t.title, value: t.id }))}
        />
      )}
      {link && (
        <Choice
          visible
          label="成员反馈"
          value={feedback}
          change={setFeedback}
          options={[
            { label: '不关联', value: 'none' },
            ...d.options.map((o) => ({ label: o.label, value: o.id })),
          ]}
        />
      )}
      {(compare || action === '拆分') && key && (
        <>
          <Choice
            visible
            label={compare ? '相同场景与环境的新案例' : '单独成项的案例'}
            value={key}
            change={setPick}
            options={candidates.map((r, i) => ({ label: i + 1 + ' · ' + sampleLabel(r), value: r.key }))}
          />
          <Button type="button" variant="outline" onClick={() => inspect(key)}>
            核对所选案例
          </Button>
        </>
      )}
      {!merge && !link && (
        <Note
          label={
            register
              ? '已实施的改动'
              : action.startsWith('回归')
                ? '合成用例与实际回归结果'
                : action === '纠正'
                  ? '纠正后的判断与理由'
                  : '复核依据'
          }
          note={note}
          set={setNote}
        />
      )}
      <Button
        type="button"
        disabled={
          busy ||
          (merge
            ? !selected
            : link
              ? feedback === (d.feedback ?? 'none')
              : !note.trim() || (register && (!version.trim() || !expected.trim())))
        }
        onClick={submit}
      >
        {busy && <Spinner data-icon="inline-start" />}
        {busy ? '保存中' : '保存' + action}
      </Button>
      {d.events.length > 0 && (
        <>
          <Separator />
          <SectionHead title="跟进记录" />
          <ol className="grid gap-3 text-sm">
            {d.events
              .slice()
              .reverse()
              .map((event, i) => (
                <li key={i} className="grid gap-1">
                  <span className="text-muted-foreground">
                    {time(event.at)} · {event.action}
                  </span>
                  <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{event.note}</span>
                </li>
              ))}
          </ol>
        </>
      )}
    </>
  )
}
