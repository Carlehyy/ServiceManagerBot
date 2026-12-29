import { useEffect, useState } from 'react'
import { Check, ChevronsUpDown } from 'lucide-react'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Command, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Skeleton } from '@/components/ui/skeleton'
import { AccountAvatar } from '@/components/account-avatar'
import { root, type ProjectMember } from './model'

export function Person({ member }: { member: ProjectMember }) {
  return (
    <span className="flex min-w-0 items-center gap-2" title={member.username}>
      <AccountAvatar size="sm" name={member.name} avatarRef={member.avatarRef} />
      <span className="truncate">{member.name}</span>
    </span>
  )
}

export function MemberPicker({
  value,
  me,
  change,
  id = 'assignee',
}: {
  id?: string
  value: ProjectMember
  me: ProjectMember
  change: (member: ProjectMember) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<ProjectMember[] | null>(null)
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const term = query.trim()
  useEffect(() => {
    if (!open || !term) return
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const data = await api<{ members: ProjectMember[] }>('GET', root + '/members?q=' + encodeURIComponent(term), undefined, {
          signal: controller.signal,
        })
        if (!controller.signal.aborted) setResults(data.members)
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      }
    }, 200)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [open, term, retry])
  function search(next: string) {
    if (next.trim() !== term) {
      setResults(null)
      setFailed(false)
    }
    setQuery(next)
  }
  return (
    <Popover
      open={open}
      modal
      onOpenChange={(next) => {
        search('')
        setOpen(next)
      }}
    >
      <PopoverTrigger asChild>
        <Button type="button" id={id} variant="outline" className="w-full justify-between">
          <span className="flex min-w-0 items-center gap-2">
            <Person member={value} />
            <span className="truncate text-muted-foreground">{value.username === me.username ? '我' : value.username}</span>
          </span>
          <ChevronsUpDown aria-hidden className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[var(--radix-popover-trigger-width)]">
        <Command shouldFilter={false}>
          <CommandInput
            aria-label="搜索姓名或工号"
            placeholder="搜索姓名或工号"
            maxLength={80}
            value={query}
            onValueChange={search}
          />
          <CommandList>
            {(term ? (results ?? []) : [me]).map((person) => (
              <CommandItem
                key={person.username}
                value={person.username}
                onSelect={() => {
                  change(person)
                  search('')
                  setOpen(false)
                }}
              >
                <Person member={person} />
                <span className="truncate text-muted-foreground">{person.username === me.username ? '我' : person.username}</span>
                {person.username === value.username && <Check />}
              </CommandItem>
            ))}
            {term && (
              <div role="status">
                {failed ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setFailed(false)
                      setRetry((r) => r + 1)
                    }}
                  >
                    搜索失败，重试
                  </Button>
                ) : !results ? (
                  <Skeleton className="h-8" />
                ) : (
                  !results.length && <p className="p-3 text-muted-foreground">没有匹配的成员</p>
                )}
              </div>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
