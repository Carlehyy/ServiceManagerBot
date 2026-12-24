import { Badge } from "../../../components/reui/badge"

import { Button } from "../../../components/ui/button"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../../components/ui/select"

import {
  requestConnect,
  setConnectionsScope,
  useConnectionsScope,
} from "./connections-controls"
import { SCOPE_OPTIONS, type EnvironmentScope } from "./data"
import { UI_ICONS } from "./icons"

/**
 * The scope select and Connect Source. They read and write the connections
 * store, so they work wherever they render: in the block's own header, or,
 * on Home, in the shell's header through the route's `staticData`.
 */
export function ConnectionsActions() {
  const scope = useConnectionsScope()

  return (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
      <Select
        value={scope}
        items={SCOPE_OPTIONS}
        onValueChange={(next) => {
          const match = SCOPE_OPTIONS.find((option) => option.value === next)
          if (match) setConnectionsScope(match.value)
        }}
      >
        {/* Fits its value on a phone, where "All Environments" reads "All";
            the list keeps the full names. */}
        <SelectTrigger className="md:w-44" aria-label="环境">
          <SelectValue>
            {(value: EnvironmentScope) => {
              const option = SCOPE_OPTIONS.find(
                (candidate) => candidate.value === value
              )
              if (!option?.short) return option?.label
              return (
                <>
                  <span className="md:hidden">{option.short}</span>
                  <span className="max-md:hidden">{option.label}</span>
                </>
              )
            }}
          </SelectValue>
        </SelectTrigger>
        <SelectContent align="end" alignItemWithTrigger={false}>
          <SelectGroup>
            {SCOPE_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
      <Button
        type="button"
        onClick={(event) => requestConnect(event.currentTarget)}
      >
        {UI_ICONS.plus}
        {/* One flex item, so the space before Source stays a space; on a
            phone it ends the line and takes no width. */}
        <span>
          连接<span className="max-md:hidden">数据源</span>
        </span>
      </Button>
    </div>
  )
}

export function ConnectionsHeader({
  failingCount,
  subtitle,
  heading = true,
  actions = true,
}: {
  failingCount: number
  subtitle: string
  /** false leaves out the title, the failing badge and the subtitle. */
  heading?: boolean
  /** false leaves out the scope select and Connect Source, for a page that
   *  renders ConnectionsActions somewhere else. */
  actions?: boolean
}) {
  if (!heading) return actions ? <ConnectionsActions /> : null

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="text-lg leading-tight font-semibold tracking-tight text-foreground">
            连接
          </h2>
          {failingCount > 0 ? (
            <Badge variant="destructive-light" className="tabular-nums">
              {failingCount} 个失败
            </Badge>
          ) : null}
        </div>
        <p className="text-sm text-muted-foreground">{subtitle}</p>
      </div>

      {actions ? <ConnectionsActions /> : null}
    </div>
  )
}
