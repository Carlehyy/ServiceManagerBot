/**
 * 「添加人员」弹窗：优先在线检索员工目录选人（与消息推送同一检索接口，只返回在职人员），
 * 目录里搜不到时展开手输 WeLink 工号兜底。选中的人进入草稿：加入白名单（默认游客）或加入黑名单，
 * 点人员名单标题右侧的「保存权限策略」后生效（有未保存改动时才出现）。
 *
 * 安全口径：弹窗只改草稿，不直接写策略；已在白名单且带角色 / 绑定的人不在这里直接拉黑，
 * 请到名单里对其点「拉黑」走二次确认。
 */
import { useEffect, useState } from 'react'
import { Ban, ChevronDown, UserPlus } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { DirectoryLoginPanel, type useDirectoryLogin } from '../push/DirectoryLogin'
import { RecipientResults, RecipientSearchInput, type useRecipientSearch } from '../push/RecipientSearch'
import type { PushEmployee } from '../push/pushApi'
import { addToBlocklist, addToWhitelist, normalizePersonId, personDependencies } from './peopleDirectory'
import { normId, type AccessPolicy, type PolicyOperator } from './policyFlow'

type AddTarget = 'whitelist' | 'blocklist'

export function AddPeopleDialog({ open, onOpenChange, draft, operators, update, onKnown, searchState, directoryLogin }: {
  searchState: ReturnType<typeof useRecipientSearch>
  directoryLogin: ReturnType<typeof useDirectoryLogin>
  open: boolean
  onOpenChange: (open: boolean) => void
  draft: AccessPolicy
  operators: readonly PolicyOperator[]
  update: (fn: (p: AccessPolicy) => AccessPolicy) => void
  /** 登记已查到的人，加入名单后表格立刻显示姓名。 */
  onKnown: (employees: readonly PushEmployee[]) => void
}) {
  const { query, setQuery, state: search, refresh } = searchState
  const { login, begin, cancel } = directoryLogin
  const [manualOpen, setManualOpen] = useState(false)
  const [manualId, setManualId] = useState('')
  const [added, setAdded] = useState(0)

  // 关闭即清空输入，下次打开从头开始。
  useEffect(() => {
    if (open) return
    setQuery('')
    setManualId('')
    setManualOpen(false)
    setAdded(0)
  }, [open, setQuery])

  // 检索结果里的姓名先登记，加入名单后无需再查。
  useEffect(() => {
    if (search.status === 'done') onKnown(search.employees)
  }, [search.status, search.employees, onKnown])

  const white = new Set(Object.keys(draft.people).map(normId))
  const block = new Set(draft.blocked.map(normId))
  const listed = [...white, ...block]
  const manualValid = normalizePersonId(manualId) !== null
  const directoryAction = search.status === 'error' && <div className="flex flex-wrap items-start gap-2">
    <Button type="button" variant="outline" size="xs" onClick={refresh}>重试检索</Button>
    {search.errorCode === 'directory_unavailable'
      && <DirectoryLoginPanel login={login} onBegin={() => void begin()} onCancel={() => void cancel()} />}
  </div>

  const add = (target: AddTarget, rawId: string, employee?: PushEmployee) => {
    const result = target === 'whitelist' ? addToWhitelist(draft, rawId) : addToBlocklist(draft, rawId)
    if (!result) {
      toast.error(`「${rawId.trim()}」不是有效的 WeLink 工号`)
      return
    }
    const id = result.id
    const label = employee?.name ? `${employee.name}（${id}）` : id
    if (target === 'blocklist' && personDependencies(draft, operators, id).length > 0) {
      toast.warning(`${label} 已在白名单并带有角色或绑定，请在名单里对其点「拉黑」`)
      return
    }
    if (result.changed) update(current => {
      if (current === draft) return result.policy
      if (target === 'blocklist' && personDependencies(current, operators, id).length > 0) return current
      const change = target === 'whitelist' ? addToWhitelist(current, id) : addToBlocklist(current, id)
      return change?.policy ?? current
    })
    if (!result.changed) {
      toast.message(target === 'whitelist' ? `${label} 已在草稿白名单中` : `${label} 已在草稿黑名单中`)
    } else if (target === 'whitelist') {
      toast.success(block.has(id) ? `已将 ${label} 移出黑名单并加入草稿白名单，保存后生效` : `已将 ${label} 加入草稿白名单（游客），保存后生效`)
    } else {
      toast.warning(`已将 ${label} 加入草稿黑名单，保存后生效`)
    }
    if (result.changed) setAdded(count => count + 1)
    setManualId('')
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="sm:max-w-lg">
      <DialogHeader>
        <DialogTitle>添加人员</DialogTitle>
        <DialogDescription>
          按姓名、工号或 WeLink 账号搜索同事，也可手动输入工号。添加后请在人员名单标题右侧点「保存权限策略」。
        </DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-2">
        <RecipientSearchInput value={query} onChange={setQuery} />
        <RecipientResults query={query} state={search} selectedAccounts={listed} maxRows action={directoryAction}
          trailing={employee => {
            const id = normalizePersonId(employee.account)
            if (!id || white.has(id)) return null
            const name = employee.name || id
            return <div className="flex shrink-0 items-center gap-1.5">
              <Button type="button" variant={block.has(id) ? 'outline' : 'default'} size="xs"
                onClick={() => add('whitelist', employee.account, employee)} aria-label={`将 ${name} 加入白名单`}>
                {block.has(id) ? '移回白名单' : '白名单'}
              </Button>
              {!block.has(id) && <Button type="button" variant="outline" size="xs"
                onClick={() => add('blocklist', employee.account, employee)} aria-label={`将 ${name} 加入黑名单`}>黑名单</Button>}
            </div>
          }} />
      </div>

      <Collapsible open={manualOpen} onOpenChange={setManualOpen} className="group rounded-lg border">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost"
            className="h-auto w-full justify-start gap-2 rounded-lg px-3 py-2 text-left text-sm font-normal text-muted-foreground hover:bg-transparent hover:text-foreground">
            <ChevronDown aria-hidden data-icon="inline-start" className="size-4 transition-transform group-data-[state=open]:rotate-180" />
            搜不到？手动输入 WeLink 工号
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent className="border-t p-3">
          <div className="flex flex-col gap-2">
            <Input value={manualId} onChange={e => setManualId(e.target.value)} placeholder="例如 wx100001" aria-label="WeLink 工号"
              aria-invalid={Boolean(manualId) && !manualValid} autoComplete="off" spellCheck={false}
              onKeyDown={e => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                e.preventDefault()
                if (manualValid) add('whitelist', manualId)
              }} />
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" size="sm" disabled={!manualValid} onClick={() => add('whitelist', manualId)}>
                <UserPlus data-icon="inline-start" />加入白名单
              </Button>
              <Button type="button" variant="outline" size="sm" disabled={!manualValid} onClick={() => add('blocklist', manualId)}>
                <Ban data-icon="inline-start" />加入黑名单
              </Button>
            </div>
            {manualId !== '' && !manualValid && <p className="text-xs text-destructive">不是有效的 WeLink 工号</p>}
          </div>
        </CollapsibleContent>
      </Collapsible>

      <DialogFooter>
        <span className="mr-auto text-xs leading-5 text-muted-foreground">{added > 0 ? `本次已加入 ${added} 人` : '可连续添加多人'}</span>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>完成</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
