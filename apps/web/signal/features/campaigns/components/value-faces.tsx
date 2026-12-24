import { memo, type ComponentProps, type ReactNode } from "react"
import { Badge } from "../../../components/reui/badge"
import { IconTile } from "../../../components/reui/icon-tile"
import { cn } from "cn"

import { Avatar, AvatarFallback, AvatarImage } from "../../../components/ui/avatar"
import { Progress } from "../../../components/ui/progress"

import { formatPercent } from "./campaign-metrics"
import {
  STATUS_LABEL,
  CHANNELS,
  COUNTRY_NAME,
  OWNER_BY_ID,
  statusBadgeVariant,
  type CampaignStatus,
  type Channel,
  type CountryCode,
} from "./data"

export function ChannelTile({ channel }: { channel: Channel }) {
  return (
    <IconTile variant="outline" size="sm" aria-hidden="true">
      {CHANNELS[channel].logo}
    </IconTile>
  )
}

/** Logo plus label; the logo sits at text height beside text-sm. */
export function ChannelFace({ channel }: { channel: Channel }) {
  return (
    <span className="flex min-w-0 items-center gap-2 [&_svg]:size-4 [&_svg]:shrink-0">
      {CHANNELS[channel].logo}
      <span className="truncate">{CHANNELS[channel].label}</span>
    </span>
  )
}

export const StatusFace = memo(function StatusFace({
  status,
}: {
  status: CampaignStatus
}) {
  return <Badge variant={statusBadgeVariant[status]}>{STATUS_LABEL[status]}</Badge>
})

/** Decorative: the name or ISO code always sits beside it. */
export function CountryFlag({ code }: { code: CountryCode }) {
  return (
    <img
      src={new URL(`../../../assets/${code.toLowerCase()}.svg`, import.meta.url).href}
      alt=""
      width={16}
      height={16}
      loading="lazy"
      decoding="async"
      className="size-4 shrink-0 rounded-full object-cover"
    />
  )
}

export function CountryFace({
  code,
  named = true,
}: {
  code: CountryCode
  named?: boolean
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <CountryFlag code={code} />
      {named ? (
        <span className="truncate">{COUNTRY_NAME[code]}</span>
      ) : (
        <>
          <span aria-hidden="true" className="font-mono text-xs">
            {code}
          </span>
          <span className="sr-only">{COUNTRY_NAME[code]}</span>
        </>
      )}
    </span>
  )
}

/** The small stock avatar sits at text height beside text-sm. */
export function OwnerAvatar({ ownerId }: { ownerId: string }) {
  const owner = OWNER_BY_ID.get(ownerId)
  if (!owner) return null
  return (
    <Avatar size="sm" className="shrink-0">
      {owner.avatar ? <AvatarImage src={owner.avatar} alt="" /> : null}
      <AvatarFallback>{owner.initials}</AvatarFallback>
    </Avatar>
  )
}

export function OwnerFace({ ownerId }: { ownerId: string }) {
  const owner = OWNER_BY_ID.get(ownerId)
  if (!owner) return <span className="text-muted-foreground">未分配</span>

  return (
    <span className="flex min-w-0 items-center gap-2">
      <OwnerAvatar ownerId={ownerId} />
      <span className="truncate">{owner.name}</span>
    </span>
  )
}

/** Signed change: the sign carries direction, so tone is never the only cue. */
export function DeltaFace({
  change,
  lowerIsBetter = false,
  className,
}: {
  change: number | null
  lowerIsBetter?: boolean
  className?: string
}) {
  if (change === null) {
    return (
      <span className={cn("text-xs text-muted-foreground", className)}>
        新增
      </span>
    )
  }

  const rising = change >= 0
  const good = lowerIsBetter ? !rising : rising

  return (
    <span
      className={cn(
        "text-xs tabular-nums",
        good ? "text-success" : "text-destructive",
        className
      )}
    >
      {rising ? "+" : "-"}
      {formatPercent(Math.abs(change))}
    </span>
  )
}

export type BarTone = "accent" | "muted" | "track"

/** Mini-bar tones, defined once: grid cells, the sheet and its legend use them.
 *  The track tone is also a whole's remainder. */
export const BAR_TONE: Record<BarTone, string> = {
  accent: "bg-blue-500",
  muted: "bg-muted-foreground/60",
  track: "bg-muted-foreground/30",
}

const INDICATOR_TONE: Record<Exclude<BarTone, "track">, string> = {
  accent: "**:data-[slot=progress-indicator]:bg-blue-500",
  muted: "**:data-[slot=progress-indicator]:bg-muted-foreground/60",
}

/** The stock Progress on an h-1.5 track; the track tone keeps it visible on
 *  a hovered or selected row. */
export function MiniBar({
  value,
  tone,
  className,
}: {
  value: number
  tone: Exclude<BarTone, "track">
  className?: string
}) {
  return (
    <Progress
      value={value}
      aria-hidden="true"
      className={cn(
        "**:data-[slot=progress-track]:h-1.5 **:data-[slot=progress-track]:bg-muted-foreground/30",
        INDICATOR_TONE[tone],
        className
      )}
    />
  )
}

/** Part of whole: whole segments with a real gap, so no stroke eats the round
 *  ends, and each keeps a sliver when its share is tiny. */
export function ShareBar({
  parts,
  className,
  ...props
}: ComponentProps<"div"> & {
  parts: ReadonlyArray<{ key: string; share: number; tone: BarTone }>
}) {
  return (
    <div className={cn("flex h-1.5 gap-0.5", className)} {...props}>
      {parts.map((part) => (
        <span
          key={part.key}
          className={cn("min-w-1 rounded-full", BAR_TONE[part.tone])}
          style={{ flexGrow: part.share, flexBasis: 0 }}
        />
      ))}
    </div>
  )
}

/** A small dot between rendered segments, never a typed glyph. */
export function DotSeparator() {
  return (
    <span
      aria-hidden="true"
      className="size-1 shrink-0 rounded-full bg-muted-foreground/40"
    />
  )
}

/** A filter chip value: the first pick's face, then +N for the rest. */
export function FirstFacePlus({
  values,
  face,
  empty,
}: {
  values: string[]
  face: (value: string) => ReactNode
  empty: string
}) {
  if (values.length === 0) return <>{empty}</>
  return (
    <span className="flex min-w-0 items-center gap-1">
      <span className="flex min-w-0">{face(values[0])}</span>
      {values.length > 1 ? (
        <Badge variant="outline" className="shrink-0 tabular-nums">
          +{values.length - 1}
        </Badge>
      ) : null}
    </span>
  )
}
