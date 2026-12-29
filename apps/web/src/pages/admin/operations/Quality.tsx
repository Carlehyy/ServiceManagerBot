import { useState } from 'react'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { FramePanel } from '@/components/reui/frame'
import { SectionHead } from '@/components/layout'
import { Choice, type Original, type SampleRow, type Save } from './shared'

export function matchesQuality(r: SampleRow, value: string) {
  const q = r.quality
  if (value === '全部案例') return true
  if (value === '评估样本') return !!q
  if (value === '新出现的偏差') return q?.delta === '新增偏差'
  if (value === '已修正') return q?.delta === '修正'
  if (value === '未标注') return !q
  return q?.result === value || !!r.indicators?.includes(value)
}
const ratio = (n: number, total: number) =>
  total ? n + ' / ' + total + ' · ' + Math.round((n / total) * 100) + '%' : '暂无样本'

export function QualityPanel({
  rows,
  filter,
  select,
}: {
  rows: SampleRow[]
  filter: string
  select: (v: string) => void
}) {
  const labelled = rows.flatMap((r) => (r.quality ? [r.quality] : []))
  const scored = labelled.filter((q) => q.result !== '待分析')
  const paired = scored.filter((q) => q.delta)
  const signals = [...new Set(rows.flatMap((r) => r.indicators ?? []))]
  const count = (key: string) => rows.filter((r) => matchesQuality(r, key)).length
  const metrics = [
    ['判断与线索一致', ratio(count('一致'), scored.length)],
    ['误报 / 不应告警', ratio(count('误报'), scored.filter((q) => q.expected === '不告警').length)],
    ['漏报 / 应告警', ratio(count('漏报'), scored.filter((q) => q.expected === '应告警').length)],
  ]
  const options = [
    '全部案例',
    '评估样本',
    '未标注',
    '已修正',
    '新出现的偏差',
    ...new Set(labelled.map((q) => q.result)),
    ...signals,
  ]
  return (
    <FramePanel>
      <div className="grid gap-3">
        <SectionHead
          title="分析质量评估"
          desc={
            labelled.length
              ? '独立复核 ' +
                labelled.filter((q) => q.origin === '独立复核').length +
                ' 条 · 管理员标注 ' +
                labelled.filter((q) => q.origin === '管理员').length +
                ' 条 · 按当前来源统计'
              : '打开已分析案例，标注预期后即可评估。'
          }
        />
        {!!labelled.length && (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              {metrics.map(([name, value]) => (
                <div className="grid gap-1 text-sm" key={name}>
                  <span className="text-muted-foreground">{name}</span>
                  <strong className="tabular-nums">{value}</strong>
                </div>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">
              只比较判断时，模型一致 {scored.filter((q) => q.modelResult === '一致').length}{' '}
              条，平台核验后一致 {scored.filter((q) => q.judgment === '一致').length}{' '}
              条。问题与疑似问题均计为告警。
            </p>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span>前后可比 {paired.length} 条</span>
              <Badge variant="secondary">上次一致 {paired.filter((q) => q.before === '一致').length}</Badge>
              <Badge variant="secondary">本次一致 {paired.filter((q) => q.result === '一致').length}</Badge>
              <Badge variant="success-light">已修正 {count('已修正')}</Badge>
              <Badge variant="warning-light">新增偏差 {count('新出现的偏差')}</Badge>
            </div>
          </>
        )}
        {signals.length > 0 && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-muted-foreground">需求与线索</span>
            {signals.map((v) => (
              <Button
                key={v}
                type="button"
                size="sm"
                variant={filter === v ? 'secondary' : 'outline'}
                aria-pressed={filter === v}
                onClick={() => select(filter === v ? '全部案例' : v)}
              >
                {v} · {count(v)}
              </Button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>筛选案例</span>
          <Choice
            label="评估与线索"
            value={filter}
            change={select}
            options={[...new Set([...options, filter])].map((value) => ({
              value,
              label: value + ' ' + count(value),
            }))}
          />
        </div>
      </div>
    </FramePanel>
  )
}

export function LabelEditor({ data, save, busy }: { data: Original; save: Save; busy: boolean }) {
  const q = data.quality
  const [expected, setExpected] = useState<string>(q?.expected ?? '未标注')
  const [signals, setSignals] = useState<string[]>(q?.signals ?? [])
  const ref = data.reference
  if (!ref) return null
  const changed = expected !== (q?.expected ?? '未标注') || signals.join() !== (q?.signals ?? []).join()
  return (
    <div className="grid gap-3">
      <SectionHead
        title="评估预期"
        desc={
          q
            ? [
                q.origin,
                q.before && '上次' + q.before,
                '本次' + q.result,
                q.delta,
                q.missing.length ? '缺少' + q.missing.join('、') : undefined,
              ]
                .filter(Boolean)
                .join(' · ')
            : '仅用于对照，不向模型发送。'
        }
      />
      <div className="flex flex-wrap items-center gap-2">
        <Choice
          label="预期判断"
          options={['未标注', '应告警', '不告警', '需核实']}
          value={expected}
          change={setExpected}
        />
        {expected !== '未标注' && (
          <Choice
            label="必查线索"
            value="添加线索"
            options={['添加线索', ...ref.options.filter((k) => !signals.includes(k))]}
            change={(v) => {
              if (v !== '添加线索') setSignals([...signals, v])
            }}
          />
        )}
        <Button
          disabled={busy || !changed}
          type="button"
          variant="outline"
          onClick={() =>
            save({
              action: '评估标注',
              items: [
                {
                  key: ref.key,
                  revision: ref.revision,
                  expected: expected === '未标注' ? null : expected,
                  signals: expected === '未标注' ? [] : signals,
                },
              ],
            })
          }
        >
          保存标注
        </Button>
      </div>
      {expected !== '未标注' && signals.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {signals.map((s) => (
            <Button
              type="button"
              size="sm"
              key={s}
              variant="secondary"
              aria-label={'移除' + s}
              onClick={() => setSignals(signals.filter((k) => k !== s))}
            >
              {s} ×
            </Button>
          ))}
        </div>
      )}
    </div>
  )
}
