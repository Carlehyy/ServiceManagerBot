import { QualityPanel, matchesQuality } from './Quality'
import { useEffect, useState, useRef } from 'react'
import { RefreshCw, Settings2, ScanSearch, Activity } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { PageHead, EmptyState, SectionHead } from '@/components/layout'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { Badge } from '@/components/reui/badge'
import { Alert, AlertTitle, AlertDescription } from '@/components/reui/alert'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Dialog, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Input } from '@/components/ui/input'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Choice,
  verdictLabel,
  Grid,
  Status,
  root,
  time,
  type Detail,
  type Original,
  type Overview,
  type SampleRow,
  type Save,
} from './shared'
import { Evidence, Review } from './Review'
import { Briefing } from './Briefing'
import { Settings } from './Settings'

const tabs = ['改进事项', '使用与需求', '运行健康']
const conclusion = (r: SampleRow) =>
  r.exercise ? (r.exercise === '来源待核' ? r.exercise : '明确测试与验收') : r.concealed ? '已遮盖' : r.requested ? '待重评' : verdictLabel(r.verdict)
const all = '全部来源'
function issueParam() {
  return new URLSearchParams(window.location.search).get('issue') ?? ''
}
export default function OperationsPage() {
  const [tab, setTab] = useState('运营建议'),
    [days, setDays] = useState('7')
  const [source, setSource] = useState(all),
    [status, setStatus] = useState('全部状态'),
    [verdict, setVerdict] = useState('全部判断'),
    [filter, setFilter] = useState(''),
    [score, setScore] = useState('全部案例'),
    [scene, setScene] = useState('全部场景')
  const [data, setData] = useState<Overview>(),
    [error, setError] = useState(''),
    [loading, setLoading] = useState(true)
  const [issue, setIssue] = useState(issueParam),
    [detail, setDetail] = useState<Detail>(),
    [original, setOriginal] = useState<Original>()
  const [settings, setSettings] = useState(false),
    [sample, setSample] = useState(''),
    [dialogError, setDialogError] = useState('')
  const [refresh, setRefresh] = useState(0),
    [busy, setBusy] = useState(false)
  const fallback = useRef<HTMLButtonElement>(null)
  const reload = () => setRefresh((n) => n + 1)
  const openIssue = (id: string) => {
    const url = new URL(window.location.href)
    if (id) url.searchParams.set('issue', id)
    else url.searchParams.delete('issue')
    window.history.replaceState(window.history.state, '', url)
    setIssue(id)
    setSample('')
    setDetail(undefined)
    setOriginal(undefined)
    setDialogError('')
  }
  const inspect = (id: string) => {
    setSample(id)
    setOriginal(undefined)
    setDialogError('')
  }
  const close = () => {
    if (!busy) {
      setSettings(false)
      openIssue('')
    }
  }
  useEffect(() => {
    const controller = new AbortController()
    const options = { signal: controller.signal }
    setLoading(true)
    api<Overview>('GET', root + '?days=' + days, undefined, options)
      .then((value) => {
        if (!controller.signal.aborted) {
          setData(value)
          setError('')
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) {
          setData(undefined)
          setError(e.message)
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [days, refresh])
  useEffect(() => {
    if (!data || original || detail || settings) return
    const timer = window.setTimeout(reload, data.analysis.busy ? 5000 : 60000)
    return () => clearTimeout(timer)
  }, [data, original, detail, settings])
  useEffect(() => {
    const controller = new AbortController(),
      options = { signal: controller.signal }
    const failed = (e: Error) => {
      if (!controller.signal.aborted) {
        setDialogError(e.message)
        setOriginal(undefined)
        setDetail(undefined)
      }
    }
    if (sample)
      api<Original>('GET', root + '/cases/' + encodeURIComponent(sample), undefined, options)
        .then((raw) => {
          if (!controller.signal.aborted) setOriginal(raw)
        })
        .catch(failed)
    else if (issue)
      api<Detail>('GET', root + '/issues/' + encodeURIComponent(issue), undefined, options)
        .then((value) => {
          if (!controller.signal.aborted) setDetail(value)
        })
        .catch(failed)
    return () => controller.abort()
  }, [issue, sample, refresh])
  const save: Save = async (command) => {
    if (busy) return
    setBusy(true)
    try {
      const result = await api<{ id?: string }>('POST', root, command)
      if (result.id) openIssue(result.id)
      setSettings(false)
      reload()
      toast.success(command.action === '分析' ? '已启动分析' : '已保存')
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const a = data?.analysis
  const mode = a?.automation.warning
    ? '自动分析需要关注'
    : !a?.model
      ? '仅规则检查'
      : a.paused
        ? 'AI 分析已暂停'
        : a.busy
          ? '正在分析'
          : a.used >= a.limit
            ? '今日额度已用完'
            : a.failed
              ? '部分分析失败'
              : 'AI 自动分析'
  const samples = data?.samples.filter((r) => source === all || source === r.source) ?? []
  const issues =
    data?.issues.filter(
      (i) =>
        (source === all || source === i.source) &&
        (status === '全部状态' || i.state === status) &&
        (i.title + i.category).includes(filter.trim()),
    ) ?? []
  const sources = [all, ...(data?.coverage.map((c) => c.source) ?? [])]
  const distribution = [...new Set(samples.map(conclusion))].map((v) => ({
    value: v,
    label: v + ' ' + samples.filter((r) => conclusion(r) === v).length,
  }))
  const selectedVerdict = distribution.some((x) => x.value === verdict) ? verdict : '全部判断'
  const scenes = ['全部场景', ...new Set(samples.map((r) => r.scene))]
  const selectedScene = scenes.includes(scene) ? scene : '全部场景'
  const pending = data?.issues.filter((i) => ['待复核', '疑似复发'].includes(i.state)).length ?? 0
  const changeSource = (v: string) => {
    setSource(v)
    setScore('全部案例')
    setScene('全部场景')
  }
  const list = (rows: SampleRow[], health = false) => (
    <Grid
      key={source + scene + selectedVerdict + days + tab + score}
      rows={rows}
      title={health ? '异常记录' : '任务案例'}
      empty={health ? '所选范围没有规则异常' : '所选范围暂无案例'}
      desc={health ? '未采集的步骤无法判断。' : '新任务保存后会进入采集范围。'}
      columns={[
        [
          '案例',
          180,
          (r) => (
            <Button type="button" size="sm" variant="link" onClick={() => inspect(r.key)}>
              {r.source} · {time(r.at)}
            </Button>
          ),
        ],
        [
          health ? '异常线索' : '任务场景',
          180,
          (r) => (
            <span className="whitespace-normal [overflow-wrap:anywhere]">{health ? r.signal : r.scene}</span>
          ),
        ],
        ['可见结果', 180, (r) => r.status],
        ['耗时', 85, (r) => (r.elapsed === undefined ? '未知' : r.elapsed + ' ms')],
        [
          '分析',
          130,
          (r) => (
            <div className="grid justify-items-start gap-1">
              {r.exercise && <Badge variant="outline">{r.exercise}</Badge>}
              {r.exerciseReason && <span className="text-xs text-muted-foreground">{r.exerciseReason}</span>}
              <Status value={r.exercise ? verdictLabel(r.verdict) : conclusion(r)} />
              {r.quality && (
                <span className="text-xs text-muted-foreground">
                  {r.quality.result}
                  {r.quality.delta && r.quality.delta !== '持平' ? ' · ' + r.quality.delta : ''}
                </span>
              )}
            </div>
          ),
        ],
        [
          '跟进',
          110,
          (r) =>
            r.issue ? (
              <Button type="button" size="sm" variant="outline" onClick={() => openIssue(r.issue!)}>
                查看事项
              </Button>
            ) : (
              '—'
            ),
        ],
      ]}
    />
  )
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageHead
        title="平台运行"
        desc={
          data && tab !== '运营建议'
            ? '已采集 ' +
              data.samples.length +
              ' 条 · AI 已分析 ' +
              data.samples.filter((s) => s.checked).length +
              ' 条 · 普通抽查 ' +
              a!.spot +
              ' 条'
            : undefined
        }
        right={
          <>
            <Choice
              label="时间范围"
              value={days}
              change={setDays}
              options={[
                { label: '近 7 天', value: '7' },
                { label: '近 28 天', value: '28' },
              ]}
            />
            <Button
              type="button"
              variant="outline"
              ref={fallback}
              onClick={reload}
              disabled={loading}
              aria-label="刷新"
              size="icon"
            >
              <RefreshCw aria-hidden />
            </Button>
            <Button type="button" variant="outline" onClick={() => setSettings(true)} disabled={!data}>
              <Settings2 aria-hidden />
              分析设置
            </Button>
            {tab !== '运营建议' && a?.model && (
              <Button
                type="button"
                onClick={() => save({ action: '分析' })}
                disabled={
                  busy ||
                  a.paused ||
                  a.automation.singleUsed >= a.automation.singleLimit ||
                  a.used >= a.limit ||
                  a.busy ||
                  !(a.pending + a.failed)
                }
              >
                <ScanSearch aria-hidden />
                立即分析
              </Button>
            )}
          </>
        }
      />
      {loading && !data && <Skeleton className="min-h-48" role="status" aria-label="正在加载平台运行" />}
      {error && (
        <EmptyState
          title={error}
          action={
            <Button type="button" onClick={reload}>
              重试
            </Button>
          }
        />
      )}
      {data && a && (
        <>
          {(a.overflow || a.error || data.coverage.some((c) => c.missing)) && (
            <Alert variant="warning">
              <AlertTitle>部分记录未能处理</AlertTitle>
              <AlertDescription>
                {a.overflow ? '已到采集上限，仅显示最近记录。' : ''}
                {a.error ? a.failure || '分析暂未完成，请检查模型或数据源。' : ''}
                {data.coverage.filter((c) => c.missing).map((c) => c.source + '暂不可用。')}
              </AlertDescription>
            </Alert>
          )}
          <WorkspaceTabs value={tab} onValueChange={setTab} className="min-w-0 gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 max-w-full overflow-x-auto overflow-y-hidden">
                <TabsList aria-label="平台运行视图">
                  <TabsTrigger value="运营建议">运营建议</TabsTrigger>
                  {tabs.map((t) => (
                    <TabsTrigger value={t} key={t}>
                      {t}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </div>
              {tab !== '运营建议' && (
                <div className="flex flex-wrap items-center gap-2" role="status">
                  <Badge
                    variant={
                      a.automation.warning || !a.model || a.paused || a.failed || a.used >= a.limit
                        ? 'warning-light'
                        : 'success-light'
                    }
                  >
                    {mode}
                  </Badge>
                  <span className="text-sm text-muted-foreground">
                    {a.model
                      ? a.model +
                        (a.semantic ? ' · 脱敏语义' : '') +
                        ' · 今日 ' +
                        a.used +
                        '/' +
                        a.limit +
                        ' 次 · 队列 ' +
                        a.pending
                      : a.unavailable
                        ? '原模型已不可用，请重新选择'
                        : a.choices.length
                          ? '请在分析设置中选择模型'
                          : '暂无可用的平台模型'}
                  </span>
                </div>
              )}
            </div>
            <TabsContent value="运营建议" className="min-w-0">
              <Briefing
                data={data}
                inspect={inspect}
                issue={openIssue}
                reload={reload}
                settings={() => setSettings(true)}
                visible={!sample && !issue && !settings}
              />
            </TabsContent>
            {tabs.map((t, i) => (
              <TabsContent value={t} key={t} className="min-w-0">
                <Frame spacing="sm" className="min-w-0">
                  <FrameHeader className="gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <FrameTitle role="heading" aria-level={2}>
                        {[pending + ' 项待复核', '任务与需求', '采集与运行状态'][i]}
                      </FrameTitle>
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        {i === 0 && (
                          <div className="w-full sm:w-48">
                            <Input
                              aria-label="搜索事项"
                              placeholder="搜索事项或类型"
                              value={filter}
                              onChange={(e) => setFilter(e.target.value)}
                            />
                          </div>
                        )}
                        {i === 1 && (
                          <Choice
                            label="分析判断"
                            value={selectedVerdict}
                            options={['全部判断', ...distribution]}
                            change={setVerdict}
                          />
                        )}
                        <Choice label="业务来源" value={source} options={sources} change={changeSource} />
                        {i === 0 && (
                          <Choice
                            label="事项状态"
                            value={status}
                            options={[
                              '全部状态',
                              '待复核',
                              '疑似复发',
                              '已确认',
                              '待验证',
                              '已验证',
                              '误报',
                              '重评未复现',
                            ]}
                            change={setStatus}
                          />
                        )}
                        {i === 1 && (
                          <Choice
                            label="任务场景"
                            value={selectedScene}
                            options={scenes.map((s, i) => ({
                              value: s,
                              label: i ? s + ' · ' + samples.filter((r) => r.scene === s).length : s,
                            }))}
                            change={setScene}
                          />
                        )}
                      </div>
                    </div>
                    {i !== 2 && samples.length > 0 && (
                      <FrameDescription>{distribution.map((d) => d.label).join(' · ')}</FrameDescription>
                    )}
                    {!data.samples.length && (
                      <FrameDescription>
                        从 {time(data.since)} 开始采集 ·{' '}
                        {data.coverage
                          .filter((c) => c.enabled)
                          .map((c) => c.source)
                          .join('、')}
                      </FrameDescription>
                    )}
                  </FrameHeader>
                  {i === 0 ? (
                    <Grid
                      key={filter + source + status + days}
                      rows={issues}
                      title="改进事项"
                      empty={
                        !data.samples.length
                          ? '等待第一条任务记录'
                          : data.issues.length
                            ? '没有匹配的事项'
                            : '暂未发现改进事项'
                      }
                      desc={
                        !data.samples.length
                          ? '成员完成新的 AI 任务后，可在这里核对疑似问题。'
                          : '可在使用与需求中抽查未标记的任务。'
                      }
                      columns={[
                        [
                          '改进事项',
                          290,
                          (r) => (
                            <div className="grid min-w-0 justify-items-start gap-1">
                              <Button
                                type="button"
                                variant="link"
                                className="max-w-full"
                                onClick={() => openIssue(r.id)}
                              >
                                <span className="truncate" title={r.title}>
                                  {r.title}
                                </span>
                              </Button>
                              <span className="text-xs text-muted-foreground">
                                {r.source} · {r.category}
                              </span>
                              <span className="flex items-center gap-2 sm:hidden">
                                <Status value={r.state} />
                                <Status value={r.severity} />
                              </span>
                            </div>
                          ),
                        ],
                        ['影响', 120, (r) => r.count + ' 项 / ' + r.members + ' 人'],
                        ['严重度', 80, (r) => <Status value={r.severity} />],
                        ['依据', 90, (r) => r.strength],
                        ['最近记录', 125, (r) => time(r.recent)],
                        ['状态', 110, (r) => <Status value={r.state} />],
                      ]}
                    />
                  ) : (
                    <>
                      <FramePanel>
                        <div className="grid gap-4 sm:grid-cols-3">
                          {data.coverage
                            .filter((c) => source === all || source === c.source)
                            .map((c) => (
                              <div key={c.source} className="grid gap-1 text-sm">
                                <div className="flex items-center gap-2">
                                  <strong>{c.source}</strong>
                                  <Badge variant={c.missing ? 'warning-light' : 'secondary'}>
                                    {c.missing
                                      ? '采集缺失'
                                      : !c.enabled
                                        ? '未启用'
                                        : !c.turns
                                          ? '空闲'
                                          : c.checked + '/' + c.turns + ' 条已分析'}
                                  </Badge>
                                </div>
                                <span>
                                  {c.total} {c.source === '事件中枢' ? '件事项' : '个任务或轮次'} ·{' '}
                                  {c.members} 人
                                </span>
                                <span>
                                  {c.repeat} 人多次使用 · {c.flags} 条规则线索
                                </span>
                                {c.latest && (
                                  <span className="text-muted-foreground">最近记录 {time(c.latest)}</span>
                                )}
                              </div>
                            ))}
                        </div>
                      </FramePanel>
                      {i === 1 ? (
                        <>
                          {data.brief.visits.map((v) => (
                            <FramePanel key={v.name}>
                              <SectionHead
                                title={v.name + ' · 使用与性能'}
                                desc={
                                  v.members +
                                  ' 人使用，' +
                                  v.repeat +
                                  ' 人复用' +
                                  (v.p50 != null && v.p90 != null
                                    ? ' · 耗时中位数 ' +
                                      (v.p50 / 1000).toFixed(1) +
                                      ' 秒，90 分位 ' +
                                      (v.p90 / 1000).toFixed(1) +
                                      ' 秒'
                                    : ' · 暂无可比耗时') +
                                  (v.input
                                    ? ' · 已记录输入量 ' + v.input.toLocaleString() + '，无单价不估算费用'
                                    : ' · 暂无用量记录')
                                }
                              />
                            </FramePanel>
                          ))}
                          <QualityPanel
                            rows={samples}
                            filter={score}
                            select={(v) => {
                              setScore(v)
                              setVerdict('全部判断')
                              setScene('全部场景')
                            }}
                          />
                          <FramePanel>
                            <SectionHead
                              title="案例抽查"
                              desc={
                                '未满足需求 ' +
                                issuesForDemand(data, source) +
                                ' 项 · 平台知识检索 ' +
                                data.search.total +
                                ' 次，其中 ' +
                                data.search.empty +
                                ' 次无结果。直接调用外部知识库的记录未采集。'
                              }
                            />
                          </FramePanel>
                          {list(
                            samples.filter(
                              (r) =>
                                matchesQuality(r, score) &&
                                (selectedVerdict === '全部判断' || conclusion(r) === selectedVerdict) &&
                                (selectedScene === '全部场景' || selectedScene === r.scene),
                            ),
                          )}
                        </>
                      ) : (
                        <>
                          <FramePanel>
                            <SectionHead
                              title="任务异常"
                              action={<Activity aria-hidden />}
                              desc={
                                data.resources
                                  ? '平台电脑在线采样 ' +
                                    data.resources.online +
                                    '/' +
                                    data.resources.samples +
                                    ' · 通道发出 ' +
                                    data.resources.sent +
                                    ' 次，失败 ' +
                                    data.resources.failed +
                                    ' 次。按日汇总，仅供排查。'
                                  : '电脑与通道采样暂不可用'
                              }
                            />
                          </FramePanel>
                          {list(
                            samples.filter((r) => r.signal),
                            true,
                          )}
                        </>
                      )}
                    </>
                  )}
                </Frame>
              </TabsContent>
            ))}
          </WorkspaceTabs>
        </>
      )}
      <Dialog
        open={!!(issue || sample || settings)}
        onOpenChange={(v) => {
          if (!v) close()
        }}
      >
        <DialogContent returnFocusTo={() => fallback.current} className="min-w-0 sm:max-w-2xl">
          {dialogError ? (
            <>
              <DialogTitle>无法读取记录</DialogTitle>
              <DialogDescription>{dialogError}</DialogDescription>
              <Button
                type="button"
                onClick={() => {
                  setDialogError('')
                  reload()
                }}
              >
                重试
              </Button>
            </>
          ) : settings && data ? (
            <Settings data={data} busy={busy} save={save} reload={reload} />
          ) : sample && original ? (
            <Evidence
              key={sample + (original.reference?.revision ?? '')}
              data={original}
              back={issue ? () => inspect('') : undefined}
              save={save}
              busy={busy}
              mark={!issue && !data?.samples.find((r) => r.key === sample)?.issue ? sample : undefined}
            />
          ) : !sample && detail ? (
            <Review
              key={detail.id + detail.revision}
              detail={detail}
              issues={data?.issues ?? []}
              inspect={inspect}
              save={save}
              busy={busy}
            />
          ) : (
            <>
              <DialogTitle>正在读取</DialogTitle>
              <DialogDescription role="status">正在核对案例来源…</DialogDescription>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
function issuesForDemand(data: Overview, source: string) {
  return data.issues.filter(
    (i) => i.category === '未满足需求' && i.state !== '误报' && (source === all || source === i.source),
  ).length
}
