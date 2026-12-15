import type { ReactNode } from 'react'
import { RefreshCw, Save, Undo2 } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import { hasPolicyChanges, validatePolicyDraft, type AccessPolicyResp } from './policyFlow'
import { usePolicyDraft } from './policyDraftContext'
import { permissionOverview } from './policyView'

/** 首次读取策略时的占位，比例与保存条 / 统计卡 / 主卡片一致；不显示保存条的页面也不占它的位。 */
function PolicySkeleton({ showOverview, statusBar }: { showOverview: boolean; statusBar: boolean }) {
  return <div role="status" aria-label="正在读取权限策略" className="flex flex-col gap-4">
    {statusBar && <Skeleton className="h-[72px] rounded-2xl" />}
    {showOverview && <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">{[0, 1, 2, 3].map(i => <Skeleton key={i} className="h-[92px] rounded-2xl" />)}</div>}
    <Skeleton className="h-[420px] rounded-2xl" />
  </div>
}

/** 顶部保存条：策略状态、未保存提示，以及重新加载 / 保存。md 起吸顶，编辑长表单时随时可保存；吸顶时用页面底色垫住卡片下方滚过的内容。 */
function PolicyStatusBar({ view, dirty, loading, saving, stale, canSave, onLoad, onSave }: {
  view: AccessPolicyResp
  dirty: boolean
  loading: boolean
  saving: boolean
  stale: boolean
  canSave: boolean
  onLoad: () => void
  onSave: () => void
}) {
  const busy = loading || saving
  return <div className="md:sticky md:top-0 md:z-10 md:mb-2 md:bg-background md:pb-2">
    <Card className="gap-0 py-3.5 shadow-lift">
      <CardContent className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <div aria-live="polite" className="flex flex-wrap items-center gap-2">
            <h2 className="text-base leading-6 font-bold">权限策略</h2>
            <Badge variant={view.invalid ? 'destructive' : view.configured ? 'default' : 'warning'}>
              {view.invalid ? '策略无效' : view.configured ? '已配置' : '未启用'}
            </Badge>
            {dirty && <Badge variant="warning">草稿未保存</Badge>}
          </div>
          <p className="text-xs leading-5 text-muted-foreground">保存将同时提交用户、角色和助手配置页的权限草稿。</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" onClick={onLoad} disabled={busy}>
            {loading ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}
            {loading ? '加载中…' : stale || dirty ? '放弃草稿并重载' : '重新加载策略'}
          </Button>
          <Button type="button" onClick={onSave} disabled={!canSave}>
            {saving ? <Spinner data-icon="inline-start" /> : <Save data-icon="inline-start" />}{saving ? '保存中…' : '保存权限策略'}
          </Button>
        </div>
      </CardContent>
    </Card>
  </div>
}

/** 保存条与页面内保存入口共用的草稿状态：是否有改动、能否保存，以及重新加载 / 保存。 */
export function usePolicyDraftControls() {
  const { view, draft, loading, loadError, saving, stale, load, save } = usePolicyDraft()
  const dirty = view && draft ? hasPolicyChanges(draft, view.policy) : false
  const errors = view && draft ? validatePolicyDraft(draft, view) : []
  const canSave = dirty && !loading && !saving && !stale && !loadError && errors.length === 0
  return { view, draft, dirty, errors, canSave, busy: loading || saving, loading, saving, stale, loadError, load, save }
}

/**
 * 页面内的保存入口，给不显示顶部保存条的页面用（用户配置）：没有未保存改动时不渲染，
 * 有改动时给「保存权限策略」与「撤销改动」。加载或保存期间由外层框架整体 inert。
 */
export function PolicySaveActions() {
  const { dirty, canSave, busy, loading, saving, load, save } = usePolicyDraftControls()
  if (!dirty) return null
  return <>
    <Button type="button" variant="ghost" size="sm" onClick={() => void load()} disabled={busy}
      aria-label="撤销改动：放弃用户、角色和助手页的全部未保存改动，重新读取已保存的策略"
      title="放弃未保存的改动（用户、角色和助手页共用一份草稿），重新读取已保存的策略">
      {loading ? <Spinner data-icon="inline-start" /> : <Undo2 data-icon="inline-start" />}
      {loading ? '加载中…' : '撤销改动'}
    </Button>
    <Button type="button" size="sm" onClick={() => void save()} disabled={!canSave}
      title="保存用户、角色和助手页的全部未保存改动">
      {saving ? <Spinner data-icon="inline-start" /> : <Save data-icon="inline-start" />}{saving ? '保存中…' : '保存权限策略'}
    </Button>
  </>
}

/** 保存条隐藏时并入告警的重载按钮：有未保存改动或策略已被他人更新时等同放弃草稿，文案与保存条一致；在途时转圈。 */
function InlineReloadButton({ discard, loading, onClick }: { discard: boolean; loading: boolean; onClick: () => void }) {
  return <Button type="button" variant="outline" size="sm" onClick={onClick} disabled={loading}>
    {loading ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}
    {loading ? '加载中…' : discard ? '放弃草稿并重载' : '重新加载策略'}
  </Button>
}

/** 权限概览：白名单规模、角色数、主动推送的风险敞口，以及当前账号能发给谁；数值取自已加载的已保存策略。 */
function PermissionOverview({ view }: { view: AccessPolicyResp }) {
  return <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
    {permissionOverview(view).map(item => <Card key={item.key} className="gap-0 px-4 py-4 shadow-lift md:px-5">
      <dt className="text-xs leading-5 text-muted-foreground">{item.label}</dt>
      <dd className="mt-1.5 flex items-baseline gap-1.5">
        <span className={cn('font-numeric text-[28px] leading-8 font-bold tracking-[-0.02em]', item.emphasized && 'text-primary')}>{item.value}</span>
        {item.unit && <span className="text-xs text-muted-foreground">{item.unit}</span>}
      </dd>
    </Card>)}
  </dl>
}

/**
 * 策略页共享框架：保存条 + 读取/冲突/校验提示 + 概览统计。
 * 首次读取时给骨架；读取失败给重试。children 在拿到快照后渲染。
 * statusBar=false 时不显示顶部保存条：页面需自行放置保存入口（PolicySaveActions），重载按钮并入对应提示。
 */
export function PolicyDraftFrame({ children, showOverview = true, statusBar = true }: {
  children: ReactNode
  showOverview?: boolean
  statusBar?: boolean
}) {
  const { view, draft, dirty, errors, canSave, busy, loading, saving, stale, loadError, load, save } = usePolicyDraftControls()
  if (!view || !draft) return loading ? <PolicySkeleton showOverview={showOverview} statusBar={statusBar} /> : <Alert variant="destructive">
    <AlertTitle>权限策略加载失败</AlertTitle>
    <AlertDescription>
      <p>{loadError}</p>
      <Button type="button" variant="outline" size="sm" onClick={() => void load()}>重新加载权限策略</Button>
    </AlertDescription>
  </Alert>

  return <div className="flex flex-col gap-4" inert={busy}>
    {statusBar && <PolicyStatusBar
      view={view}
      dirty={dirty}
      loading={loading}
      saving={saving}
      stale={stale}
      canSave={canSave}
      onLoad={() => void load()}
      onSave={() => void save()}
    />}
    {loadError && <Alert variant="destructive">
      <AlertTitle>权限策略重新加载失败</AlertTitle>
      <AlertDescription>
        <p>{loadError} 已保留当前草稿。请重新加载策略后再保存或派发。</p>
        {!statusBar && <InlineReloadButton discard={dirty} loading={loading} onClick={() => void load()} />}
      </AlertDescription>
    </Alert>}
    {!view.configured && <Alert variant={view.invalid ? 'destructive' : 'warning'}>
      <AlertTitle>{view.invalid ? '已存储的权限策略无效' : '首次保存前，机器人入口保持静默'}</AlertTitle>
      <AlertDescription>
        {view.invalid && '机器人入口保持静默。保存会覆盖无效策略。'}
        保存前请在用户配置中核对白名单与黑名单。未列名的人只会收到开通提示，黑名单中的人不会收到回复。
      </AlertDescription>
    </Alert>}
    {stale && <Alert variant="destructive">
      <AlertTitle>策略已被其他会话更新</AlertTitle>
      <AlertDescription>
        <p>当前草稿仍保留，保存已停用。核对草稿后，重新加载最新策略再编辑。</p>
        {!statusBar && <InlineReloadButton discard loading={loading} onClick={() => void load()} />}
      </AlertDescription>
    </Alert>}
    {errors.length > 0 && <Alert variant="destructive">
      <AlertTitle>权限策略有 {errors.length} 项需要修正</AlertTitle>
      <AlertDescription>
        <ul className="list-disc pl-4">{errors.map((error, i) => <li key={i} className="mt-0.5 first:mt-0">{error}</li>)}</ul>
      </AlertDescription>
    </Alert>}
    {showOverview && <PermissionOverview view={view} />}
    {children}
  </div>
}
