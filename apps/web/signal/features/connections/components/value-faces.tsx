import { Badge } from "../../../components/reui/badge"
import { IconTile } from "../../../components/reui/icon-tile"
import { cn } from "cn"

import { Avatar, AvatarFallback, AvatarImage } from "../../../components/ui/avatar"
import { Spinner } from "../../../components/ui/spinner"

import {
  COLUMN_TYPES,
  CONNECTION_STATUS,
  ENVIRONMENTS,
  INTEGRATIONS,
  PERSON_BY_ID,
  type ColumnType,
  type ConnectionStatus,
  type Environment,
  type IntegrationId,
  type PersonId,
} from "./data"

export function DotSeparator({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-1 shrink-0 rounded-full bg-muted-foreground/40",
        className
      )}
    />
  )
}

export function StatusFace({ status }: { status: ConnectionStatus }) {
  const config = CONNECTION_STATUS[status]
  return (
    <Badge variant={config.variant}>
      {/* Decorative: the badge text already says Syncing. */}
      {status === "syncing" ? (
        <Spinner
          role="presentation"
          aria-label={undefined}
          aria-hidden="true"
        />
      ) : null}
      {config.label}
    </Badge>
  )
}

export function EnvironmentFace({ environment }: { environment: Environment }) {
  return <Badge variant="outline">{ENVIRONMENTS[environment].label}</Badge>
}

/** The integration's mark in an outline tile; the tile sizes the logo. */
export function IntegrationLogo({
  integration,
  size = "default",
  className,
}: {
  integration: IntegrationId
  size?: "xs" | "sm" | "default"
  className?: string
}) {
  return (
    <IconTile
      variant="outline"
      size={size}
      aria-hidden="true"
      className={className}
    >
      {INTEGRATIONS[integration].logo}
    </IconTile>
  )
}

export function IntegrationFace({
  integration,
  detail = false,
}: {
  integration: IntegrationId
  /** Adds the engine: "Neon Postgres". */
  detail?: boolean
}) {
  const config = INTEGRATIONS[integration]
  return (
    <span className="flex min-w-0 items-center gap-2">
      <IntegrationLogo integration={integration} size="xs" />
      <span className="truncate">{config.label}</span>
      {detail ? (
        <span className="truncate text-muted-foreground">{config.engine}</span>
      ) : null}
    </span>
  )
}

/** A column's type glyph; the label rides along in the schema view only. */
export function ColumnTypeGlyph({
  type,
  className,
}: {
  type: ColumnType
  className?: string
}) {
  return (
    <span
      title={COLUMN_TYPES[type].label}
      className={cn(
        "flex shrink-0 text-muted-foreground [&_svg:not([class*=size-])]:size-3.5",
        className
      )}
    >
      {COLUMN_TYPES[type].icon}
    </span>
  )
}

/** The face sits at text height: size-5 beside text-sm, size-4 in xs rows. */
export function OwnerAvatar({
  ownerId,
  compact = false,
}: {
  ownerId: PersonId
  compact?: boolean
}) {
  const owner = PERSON_BY_ID.get(ownerId)
  if (!owner) return null
  return (
    <Avatar size="sm" className={compact ? "size-4" : "size-5"}>
      <AvatarImage src={owner.avatar} alt="" />
      <AvatarFallback className={compact ? "text-[8px]" : "text-[9px]"}>
        {owner.initials}
      </AvatarFallback>
    </Avatar>
  )
}

export function OwnerFace({
  ownerId,
  compact = false,
}: {
  ownerId: PersonId
  compact?: boolean
}) {
  const owner = PERSON_BY_ID.get(ownerId)
  if (!owner) return <span className="text-muted-foreground">未分配</span>
  return (
    <span
      className={cn("flex min-w-0 items-center", compact ? "gap-1.5" : "gap-2")}
    >
      <OwnerAvatar ownerId={ownerId} compact={compact} />
      <span className="truncate">{owner.name}</span>
    </span>
  )
}
