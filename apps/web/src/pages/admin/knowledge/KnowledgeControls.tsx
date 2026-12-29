import { useRef } from 'react'
import { ArrowDownWideNarrow, ChevronDown, RefreshCw, Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group'
import { Spinner } from '@/components/spinner'

export function NameSearch({ label, value, change, maxLength }: { label: string; value: string; maxLength?: number; change: (value: string) => void }) {
  const input = useRef<HTMLInputElement>(null)
  return <InputGroup>
    <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
    <InputGroupInput ref={input} aria-label={label} placeholder={label} maxLength={maxLength} value={value} onChange={event => change(event.target.value)} />
    {value && <InputGroupAddon align="inline-end">
      <InputGroupButton type="button" size="icon-xs" aria-label="清除搜索" onClick={() => {
        change('')
        input.current?.focus()
      }}><X aria-hidden /></InputGroupButton>
    </InputGroupAddon>}
  </InputGroup>
}

export function SortMenu({ label, value, options, change }: {
  label: string; value: string; options: Record<string, string>; change: (value: string) => void
}) {
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button type="button" variant="ghost" aria-label={label + '，' + options[value]} title={label}>
        <ArrowDownWideNarrow aria-hidden /><span className="hidden sm:inline">{options[value]}</span><ChevronDown aria-hidden />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuRadioGroup value={value} onValueChange={change}>
        {Object.entries(options).map(([id, text]) => <DropdownMenuRadioItem key={id} value={id}>{text}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>
}

export function RefreshButton({ refreshing, disabled, refresh }: { refreshing: boolean; disabled?: boolean; refresh: () => void }) {
  return <Button type="button" variant="ghost" size="icon" aria-label="刷新" title="刷新" disabled={refreshing || disabled} onClick={refresh}>
    {refreshing ? <Spinner /> : <RefreshCw aria-hidden />}
  </Button>
}
