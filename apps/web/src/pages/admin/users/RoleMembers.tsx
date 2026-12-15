/**
 * 角色「配置」弹窗的成员区：把白名单里的人加入本角色，或移出回游客（每人只归属一个角色）。
 * 候选取已保存白名单里未拉黑、不在本角色的人：未保存的新人首次保存一律落游客，这里不让分配，只提示先保存。
 * 姓名按工号在线解析，目录不可用时回落为只显示工号并给出重试，不影响分配。
 * 所有操作只改草稿，保存统一走顶部「保存权限策略」。
 */
import { useMemo, useState } from 'react'
import { UserMinus, UserPlus, X } from 'lucide-react'
import { toast } from 'sonner'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Input } from '@/components/ui/input'
import { memberCandidates, memberDirectoryHint, pendingMemberCount, roleMembers } from './peopleDirectory'
import { GUEST_ROLE_ID, assignPersonRole, normId, type AccessPolicy } from './policyFlow'
import { usePeopleDirectory } from './usePeopleDirectory'

/** 目录信息按「姓名 / 员工号 / 工号 / 部门」参与检索。 */
function searchable(id: string, employee: { name?: string; employeeNo?: string; department?: string } | undefined): string[] {
  return [employee?.name ?? '', employee?.employeeNo ?? '', id, employee?.department ?? ''].filter(Boolean)
}

export function RoleMembersSection({ draft, update, roleId, savedWhitelist }: {
  draft: AccessPolicy
  update: (fn: (p: AccessPolicy) => AccessPolicy) => void
  roleId: string
  /** 已保存的白名单（服务端 candidates）：只有里面的人才能分配角色。 */
  savedWhitelist: readonly string[]
}) {
  const [adding, setAdding] = useState(false)
  const [addQuery, setAddQuery] = useState('')
  const [listQuery, setListQuery] = useState('')
  const isGuest = roleId === GUEST_ROLE_ID
  const members = useMemo(() => roleMembers(draft, roleId), [draft, roleId])
  const candidates = useMemo(() => memberCandidates(draft, roleId, savedWhitelist), [draft, roleId, savedWhitelist])
  // 符合条件但尚未保存的人：在这里分配会在保存时被服务端落成游客，只在界面上说明先保存。
  const pending = useMemo(() => pendingMemberCount(draft, roleId, savedWhitelist), [draft, roleId, savedWhitelist])
  const accounts = useMemo(() => Object.keys(draft.people).map(normId), [draft])
  const directory = usePeopleDirectory(accounts)
  const people = directory.people
  const directoryHint = memberDirectoryHint(directory, accounts)
  const emptyText = candidates.length
    ? pending > 0 ? `没有匹配的人员；另有 ${pending} 人尚未保存，保存后才能加入` : '没有匹配的人员'
    : pending > 0 ? '可加入的人尚未保存：请先保存权限策略' : '白名单里没有可加入的人，请先到用户配置添加'
  const nameOf = (key: string) => people.get(normId(key))?.name?.trim() || key

  const q = normId(listQuery)
  const shown = members.filter(key => {
    if (!q) return true
    return searchable(normId(key), people.get(normId(key))).some(value => normId(value).includes(q))
  })

  const remove = (key: string) => {
    update(p => assignPersonRole(p, key, GUEST_ROLE_ID))
    toast.warning(`已把 ${nameOf(key)} 移出本角色、回到游客，保存后生效`)
  }
  const add = (key: string) => {
    update(p => assignPersonRole(p, key, roleId))
    toast.success(`已把 ${nameOf(key)} 加入本角色，保存后生效`)
  }

  return <div className="flex flex-col gap-3 border-t pt-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-sm font-bold">成员 <span className="font-numeric font-normal text-muted-foreground">{members.length}</span></h3>
      {!isGuest && <Button type="button" variant="outline" size="sm" onClick={() => { setAdding(value => !value); setAddQuery('') }} aria-expanded={adding}>
        <UserPlus data-icon="inline-start" />添加成员
      </Button>}
    </div>
    <p className="text-xs leading-5 text-muted-foreground">
      {isGuest
        ? '白名单里没有分配其它角色的人都是游客，不能手动添加；在其它角色里点「移出」即回到游客。'
        : '从已保存的白名单中选择成员。每人只能加入一个角色，移出后回到游客。'}
    </p>
    {!isGuest && pending > 0 && <p className="text-xs leading-5 text-muted-foreground">
      白名单里还有 {pending} 人尚未保存，保存权限策略后才能加入本角色。
    </p>}
    {directoryHint && <p className="flex flex-wrap items-center gap-2 text-xs leading-5 text-muted-foreground">
      <span title={directory.error || undefined}>{directoryHint.text}</span>
      {directoryHint.retry && <Button type="button" variant="outline" size="xs" onClick={directory.refresh}>重试</Button>}
    </p>}

    {adding && <Command className="rounded-lg border" loop>
      <CommandInput value={addQuery} onValueChange={setAddQuery} placeholder="搜索姓名 / 工号 / 部门" aria-label="搜索可加入的成员" />
      <CommandList>
        <CommandEmpty>{emptyText}</CommandEmpty>
        <CommandGroup heading={candidates.length ? '可加入' : undefined}>
          {candidates.map(key => {
            const id = normId(key)
            const employee = people.get(id)
            return <CommandItem key={id} value={id} keywords={searchable(id, employee)} onSelect={() => add(key)}>
              <span className="min-w-0 flex-1">
                <span className="block truncate">{employee?.name?.trim() || key}</span>
                <span className="block truncate font-mono text-xs text-muted-foreground">
                  {[id, employee?.department].filter(Boolean).join(' · ')}
                </span>
              </span>
            </CommandItem>
          })}
        </CommandGroup>
      </CommandList>
    </Command>}

    {members.length === 0
      ? <p className="text-sm text-muted-foreground">暂无成员</p>
      : <div className="flex flex-col gap-2">
      {(members.length > 8 || listQuery !== '') && <Input className="h-8" value={listQuery} onChange={e => setListQuery(e.target.value)} placeholder="搜索本角色成员" aria-label="搜索本角色成员" />}
      <ul className="flex flex-col gap-1.5">
        {shown.map(key => {
          const id = normId(key)
          const employee = people.get(id)
          return <li key={id} className="flex items-center gap-3 rounded-md bg-muted/30 px-3 py-2">
            <Avatar className="size-8 bg-card" aria-hidden>
              <AvatarFallback className="bg-transparent text-[11px] font-bold">{(employee?.name?.trim() || id).charAt(0).toUpperCase()}</AvatarFallback>
            </Avatar>
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{employee?.name?.trim() || <span className="font-mono text-xs">{id}</span>}</p>
              {(employee?.name?.trim() || employee?.department) && <p className="truncate font-mono text-xs text-muted-foreground">
                {[id, employee?.department].filter(Boolean).join(' · ')}
              </p>}
            </div>
            {!isGuest && <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground hover:bg-transparent hover:text-destructive"
              onClick={() => remove(key)} aria-label={`移出 ${employee?.name?.trim() || id}`}><UserMinus /></Button>}
          </li>
        })}
        {shown.length === 0 && <li className="px-3 py-2 text-sm text-muted-foreground">没有匹配的成员</li>}
      </ul>
    </div>}

    {adding && <div className="flex justify-end">
      <Button type="button" variant="ghost" size="xs" onClick={() => setAdding(false)}><X data-icon="inline-start" />收起</Button>
    </div>}
  </div>
}
