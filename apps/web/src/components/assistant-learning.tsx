import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { AlertDialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/reui/badge'
import { Field, FieldLabel } from '@/components/ui/field'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/spinner'
import type { AssistantMessage } from './assistant-context'
import type { Conversation } from './assistant-conversation'

export function Remove({ title, remove, busy }: { title: string; remove: () => void; busy: boolean }) {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button type="button" disabled={busy} size="icon-sm" variant="ghost" aria-label={'删除' + title}>
          <Trash2 aria-hidden="true" />
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>删除{title}？</AlertDialogTitle>
          <AlertDialogDescription>删除后无法恢复。</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel type="button">取消</AlertDialogCancel>
          <AlertDialogAction type="button" variant="destructive" onClick={remove}>
            删除
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

type Method = {
  id: string
  topic: string
  audience: 'internal' | 'customer' | 'general'
  instructions: string
  state: 'draft' | 'trial' | 'active' | 'paused'
  reason?: 'validated' | 'relearning' | 'revised' | 'manual' | 'lost' | 'declined'
  wins: number
  hasCandidate: boolean
  results: { uses: number; adopted: number; rejected: number; corrected: number }
  canRestore: boolean
  sources: { room: string; request: string }[]
  version: number
}
type Count = { total: number; direct: number; adopted: number; rejected: number; unknown: number }
type Quality = {
  drafts: Count
  repeat: Count
  withSkill: Count
  withoutSkill: Count
  revisions: number
  retrieval: { calls: number; hits: number; reordered: number; fallback: number; p95: number | null }
  work: {
    natural: number
    corrected: number
    fulfilled: number
    uncertain: number
    interrupted: number
    followUps: number
    done: number
    missed: number
  }
}
export type PersonalLearning = {
  reflectionEnabled: boolean
  insights: {
    id: string
    scene: string
    label: string
    active: boolean
    paused: boolean
    retry: number
    effect: {
      uses: number
      matched: number
      repaired: number
      missed: number
      supported: number
      corrected: number
      rejected: number
      unknown: number
      committed: number
      previews: number
      reason?: 'missed' | 'corrected' | 'rejected'
    }
    sources: { room: string; via: 'request' | 'correction' | 'transaction' }[]
  }[]
  quality: Quality
  tasks: { id: string; text: string; due?: string; done: boolean }[]
  indexing: boolean
  indexStatus: string
  training: boolean
  learned: Method[]
}
type Actions = { busy: boolean; submit: (action: string, args: object) => void }

export function Outcome({
  message,
  busy,
  submit,
  room,
  archived,
}: Actions & {
  message: AssistantMessage
  room: string
  archived: boolean
}) {
  const result = message.outcome
  if (!result) return null
  const update = (value: string) => submit('feedback', { request: message.requestId, room, value })
  const learning =
    result.learning &&
    {
      pending: '已采用，正在提炼方法',
      saved: '已采用，可在设置中查看技能',
      evaluated: '已采用，已记录技能反馈',
      candidate: '已采用，新方法正在等待另一份独立稿件验证',
      failed: '已采用，学习失败',
      skipped: '已采用，未新增方法',
    }[result.learning]
  const feedback = result.learnable && !archived && message.requestId
  if (
    !result.experience?.length &&
    !result.natural &&
    !result.corrected &&
    (!result.reflection || result.reflection === 'skipped') &&
    !result.followUpId &&
    !result.followUpError &&
    !feedback &&
    !result.skill &&
    result.effect !== 'uncertain' &&
    result.retrieval !== 'fallback'
  )
    return null
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" role="status">
      {result.natural && <span>根据后续对话记录</span>}
      {result.corrected && <span>已按你的纠正暂停原方法</span>}
      {result.experience?.map((text) => (
        <span key={text} className="wrap-anywhere">
          参考经验 · {text}
        </span>
      ))}
      {result.reflection === 'pending' && (
        <span>
          <Spinner /> 正在归纳经验
        </span>
      )}
      {result.reflection === 'observed' && <span>已记录经验依据，可在设置中管理</span>}
      {result.reflection === 'failed' && <span>本次未能归纳经验</span>}
      {result.followUpError && <span>跟进事项未保存。{result.followUpError}</span>}
      {result.followUpId && <span>已另存跟进事项，不会定时外发</span>}
      {result.effect === 'uncertain' && <Badge variant="warning-light">待核实</Badge>}
      {result.draftReview === 'reordered' && (
        <span>{result.skill ? '已按技能调整段落顺序' : '已按经验调整段落顺序'}</span>
      )}
      {result.skill && (
        <span>
          沿用 {result.skill} · v{result.skillVersion}
        </span>
      )}
      {result.retrieval === 'fallback' && <span>检索不可用，已用本地记忆</span>}
      {feedback && (
        <>
          {learning && (
            <span>
              {result.learning === 'pending' && <Spinner />} {learning}
            </span>
          )}
          {result.direct && <span>已确认无需重述</span>}
          {result.canConfirm && !result.feedback && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => update('direct')}>
              无需重述，首稿采用
            </Button>
          )}
          {result.feedback === 'rejected' && <span>不采用</span>}
          {(!result.feedback || result.learning === 'failed') && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => update(result.direct ? 'direct' : 'adopted')}
            >
              {result.learning === 'failed' ? '重试学习' : result.skill ? '采用' : '采用并学习'}
            </Button>
          )}
          {result.feedback !== 'rejected' && (
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => update('rejected')}>
              {result.feedback ? '撤回采用' : '不采用'}
            </Button>
          )}
        </>
      )}
    </div>
  )
}

export function FollowUps({
  tasks,
  busy,
  submit,
  resume,
}: Actions & {
  tasks: PersonalLearning['tasks']
  resume: (id: string) => void
}) {
  if (!tasks.length) return null
  const ordered = [...tasks].sort(
    (a, b) => Number(a.done) - Number(b.done) || (a.due ?? 'z').localeCompare(b.due ?? 'z'),
  )
  return (
    <section aria-label="跟进事项" className="flex min-h-0 min-w-0 flex-col gap-2 overflow-auto">
      <h3 className="text-sm font-medium">跟进事项</h3>
      {ordered.map((t) => (
        <div key={t.id} className="flex flex-col gap-1">
          <span className="wrap-anywhere text-sm">{t.text}</span>
          <div className="flex flex-wrap items-center gap-1">
            {t.due && <span className="text-xs text-muted-foreground tabular-nums">{t.due}</span>}
            {!t.done && (
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => resume(t.id)}>
                续办
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => submit('task', { id: t.id, change: t.done ? 'reopen' : 'done' })}
            >
              {t.done ? '重新跟进' : '完成'}
            </Button>
            <Remove title="跟进事项" busy={busy} remove={() => submit('task', { id: t.id, change: 'delete' })} />
          </div>
        </div>
      ))}
      <Separator />
    </section>
  )
}

function LearningReport({ quality }: { quality: Quality }) {
  const { drafts, repeat, withSkill, withoutSkill, revisions, retrieval, work } = quality
  const rate = (count: Count) => (count.total ? count.direct + ' / ' + count.total : '暂无样本')
  return (
    <section aria-label="学习效果" className="flex min-w-0 flex-col gap-2 text-sm tabular-nums">
      <h3 className="font-medium">学习效果</h3>
      {repeat.total ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span>无需重述就采用的首稿</span>
            <span className="font-medium">{rate(repeat)}</span>
          </div>
          <p className="text-xs text-muted-foreground">
            同类任务首次交办不计。后续首稿中，{repeat.adopted - repeat.direct} 份只确认采用，{repeat.rejected}{' '}
            份未采用，{repeat.unknown} 份未反馈。
          </p>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span>用了已学技能　{rate(withSkill)}</span>
            <span>未用已学技能　{rate(withoutSkill)}</span>
          </div>
        </>
      ) : (
        <p className="text-xs text-muted-foreground">
          再写一期同类稿件，就能记录首稿是否直接采用。请在请求中写明期次和受众。
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        最近 {drafts.total} 份可评稿件中有 {revisions} 份同期追加稿，最多保留 96 份。只统计本人反馈。
      </p>
      {retrieval.calls > 0 && (
        <p className="text-xs text-muted-foreground">
          记忆检索 {retrieval.calls} 次，范围内命中 {retrieval.hits} 次，调整顺序 {retrieval.reordered} 次，降级{' '}
          {retrieval.fallback} 次。P95 耗时 {retrieval.p95} 毫秒。
        </p>
      )}
      {!!(work.natural || work.corrected) && (
        <p className="text-xs text-muted-foreground">
          近期从后续对话识别反馈 {work.natural} 次，因纠正暂停方法 {work.corrected} 次。
        </p>
      )}
      {!!(work.followUps || work.missed || work.uncertain || work.interrupted || work.fulfilled) && (
        <p className="text-xs text-muted-foreground">
          跟进完成 {work.done} / {work.followUps}。近期记录中已核验 {work.fulfilled} 项，待核实 {work.uncertain}{' '}
          项，中断 {work.interrupted} 项，跟进未保存 {work.missed} 次。
        </p>
      )}
      <Separator />
    </section>
  )
}

function EffectSummary({ item }: { item: PersonalLearning['insights'][number] }) {
  const e = item.effect
  if (!e.uses) return null
  const reason =
    e.reason &&
    {
      missed: '最近 3 次可判断的回复均未按要求呈现',
      corrected: '最近 3 次明确反馈均要求纠正',
      rejected: '最近 3 份有反馈的稿件均符合要求但未被采用，原因未确定',
    }[e.reason]
  const stats = [
    '近期 ' + e.uses + ' 个独立任务',
    e.matched && e.matched + ' 次符合要求',
    e.repaired && '其中 ' + e.repaired + ' 次调整了顺序',
    e.missed && e.missed + ' 次未符合',
    e.previews && e.committed + ' 次确认提交',
    e.supported && e.supported + ' 次正向反馈',
    e.rejected && e.rejected + ' 份未采用',
    e.corrected && e.corrected + ' 次纠正',
    e.unknown && e.unknown + ' 次效果未知',
  ].filter(Boolean)
  return (
    <div role="status" className="flex flex-col gap-1 text-xs text-muted-foreground">
      <p>{stats.join('，')}</p>
      {reason && (
        <p>
          {reason}。已停止引用，再有 {2 - item.retry} 份新依据可重新试用。
        </p>
      )}
    </div>
  )
}

function Experience({
  space,
  busy,
  submit,
  open,
}: Actions & { space: PersonalLearning; open: (room: string) => void }) {
  const update = (change: string, id?: string) => submit('reflection', { update: { change, id } })
  return (
    <section aria-label="自主反思" className="flex min-w-0 flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <FieldLabel htmlFor="assistant-reflect">自主反思</FieldLabel>
        <Switch
          id="assistant-reflect"
          checked={space.reflectionEnabled}
          disabled={busy}
          onCheckedChange={(v) => update(v ? 'enable' : 'disable')}
        />
      </div>
      <p className="text-xs text-muted-foreground">
        {space.reflectionEnabled
          ? '从你的日常要求、纠正和已提交的项目中归纳。两次独立依据后用于同类场景，不会自动执行操作。'
          : '已停止归纳和使用经验。手动记忆和已学技能仍然可用。'}
      </p>
      {space.insights.map((item) => (
        <div key={item.id} className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{item.scene}</span>
            <Badge variant={item.active ? 'success-light' : item.effect.reason ? 'warning-light' : 'outline'}>
              {item.active
                ? '使用中'
                : item.paused || !space.reflectionEnabled
                  ? '已暂停'
                  : item.effect.reason
                    ? '自动停用'
                    : '待验证'}
            </Badge>
          </div>
          <p className="text-sm wrap-anywhere">{item.label}</p>
          <EffectSummary item={item} />
          <div className="flex flex-wrap items-center gap-1">
            {item.sources.map((source, i) => (
              <Button type="button" size="sm" key={i} variant="link" disabled={busy} onClick={() => open(source.room)}>
                {{ request: '要求', correction: '纠正', transaction: '回执' }[source.via]} {i + 1}
              </Button>
            ))}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy || !space.reflectionEnabled}
              onClick={() => update(item.paused || item.effect.reason ? 'resume' : 'pause', item.id)}
            >
              {item.effect.reason ? '重新试用' : item.paused ? '恢复经验' : '暂停经验'}
            </Button>
            <Remove
              title={'经验「' + item.scene + ' · ' + item.label + '」'}
              busy={busy}
              remove={() => update('delete', item.id)}
            />
          </div>
        </div>
      ))}
      <Separator />
    </section>
  )
}

function MethodStatus({ item }: { item: Method }) {
  if (item.reason === 'relearning')
    return (
      <p className="text-xs text-muted-foreground" role="status">
        上一稿未被采用，已暂停。
        {item.hasCandidate
          ? '已找到新方法，还需另一份独立采用的稿件。'
          : '后续两份独立采用的稿件使用相同的新方法时，会自动试用新版。'}
      </p>
    )
  if (item.state === 'trial' && item.reason !== 'manual')
    return (
      <p className="text-xs text-muted-foreground">
        {item.reason === 'revised' ? '已根据后续采用稿更新。' : ''}试用后独立采用 {item.wins} / 2，满两次自动启用。
      </p>
    )
  const detail =
    item.reason &&
    {
      validated: '试用后已有两份独立稿件被采用，已自动启用。',
      lost: '采用依据已撤回或删除，已暂停。',
      declined: '本版未被采用，已暂停。可编辑后手动启用。',
      manual: '按你的设置保留，不会自动改写。',
      revised: '',
    }[item.reason]
  return detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null
}

export function LearnedMethods({
  space,
  submit,
  busy,
  open,
}: Actions & {
  space: PersonalLearning & { rooms: Conversation[] }
  open: (room: string) => void
}) {
  const [editing, setEditing] = useState<{ id: string; text: string }>()
  return (
    <>
      <LearningReport quality={space.quality} />
      <Experience space={space} busy={busy} submit={submit} open={open} />
      <section aria-label="已学技能" className="flex min-w-0 flex-col gap-3">
        <h3 className="text-sm font-medium">已学技能</h3>
        <p className="text-xs text-muted-foreground">
          两份独立采用稿使用相同方法后，助理会在同类写作中试用。请选择符合实际的采用方式。
        </p>
        {space.learned.map((item) => {
          const active = item.state === 'trial' || item.state === 'active'
          const change = (change: string, instructions?: string) => {
            submit('skill', { id: item.id, update: { change, instructions } })
            setEditing(undefined)
          }
          return (
            <div key={item.id} className="flex min-w-0 flex-col gap-2">
              <Separator />
              <div className="flex flex-wrap items-center gap-2">
                <span className="wrap-anywhere text-sm font-medium">
                  {item.topic} · v{item.version}
                </span>
                <Badge variant="outline">
                  {{ internal: '内部', customer: '客户', general: '通用' }[item.audience]}
                </Badge>
                <span className="text-xs text-muted-foreground">
                  {{ draft: '草稿', trial: '试用中', active: '已启用', paused: '已暂停' }[item.state]}
                </span>
              </div>
              <MethodStatus item={item} />
              {item.results.uses > 0 && (
                <p className="text-xs tabular-nums text-muted-foreground">
                  本版使用 {item.results.uses} 次，采用 {item.results.adopted} 次，不采用 {item.results.rejected} 次。
                  {item.results.corrected > 0 && '自动调整顺序 ' + item.results.corrected + ' 次。'}
                </p>
              )}
              {editing?.id === item.id ? (
                <Field>
                  <FieldLabel htmlFor="learned-steps">使用步骤</FieldLabel>
                  <Textarea
                    id="learned-steps"
                    disabled={busy}
                    maxLength={1024}
                    value={editing.text}
                    onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                  />
                  <div className="flex gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy || !editing.text.trim()}
                      onClick={() => change('edit', editing.text)}
                    >
                      保存步骤
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(undefined)}>
                      取消
                    </Button>
                  </div>
                </Field>
              ) : (
                <>
                  <p className="whitespace-pre-wrap wrap-anywhere text-sm">{item.instructions}</p>
                  <div className="flex flex-wrap items-center gap-1">
                    {item.sources.map((s, i) => (
                      <Button
                        key={s.request}
                        type="button"
                        size="sm"
                        variant="link"
                        disabled={busy}
                        title={space.rooms.find((r) => r.id === s.room)?.title}
                        onClick={() => open(s.room)}
                      >
                        来源 {i + 1}
                      </Button>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => change(active ? 'pause' : 'activate')}
                    >
                      {active ? '暂停' : '启用'}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => setEditing({ id: item.id, text: item.instructions })}
                    >
                      编辑
                    </Button>
                    {item.reason === 'relearning' && (
                      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => change('pause')}>
                        停止重学
                      </Button>
                    )}
                    {item.canRestore && (
                      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => change('restore')}>
                        恢复上版
                      </Button>
                    )}
                    <Remove title={'技能「' + item.topic + '」'} busy={busy} remove={() => change('delete')} />
                  </div>
                </>
              )}
            </div>
          )
        })}
      </section>
    </>
  )
}
