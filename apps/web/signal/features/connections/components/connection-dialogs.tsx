import { useMemo, type FormEvent, type RefObject } from "react"
import { zodResolver } from "@hookform/resolvers/zod"
import { cn } from "cn"
import { Controller, useForm } from "react-hook-form"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../../components/ui/alert-dialog"
import { Button } from "../../../components/ui/button"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../../components/ui/dialog"
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "../../../components/ui/field"
import { Input } from "../../../components/ui/input"

import { credentialSchema, type CredentialValues } from "./credential-schema"
import {
  AUTH_KINDS,
  consumerSentence,
  formatDay,
  plural,
  RENEW_DAYS,
  VAULT_NAME,
  type Connection,
  type ConsumerId,
} from "./data"
import { UI_ICONS } from "./icons"

/** Centred by layout, not the stock -50% translate: an odd height lands that on
 *  a half pixel and smears every 1px separator across two rows. */
const CRISP_CENTER = "inset-0 m-auto h-fit translate-x-0 translate-y-0"

// ── Delete connections ──

/** One confirm serves the row menu, the bulk bar and the sheet menu;
 *  `origin` takes focus back on Cancel. */
export type PendingDelete = (
  | {
      kind: "row"
      id: string
      name: string
      linked: number
      consumers: ConsumerId[]
    }
  | { kind: "bulk"; ids: string[]; linked: number }
) & { origin: HTMLElement | null }

export const pendingIds = (pending: PendingDelete) =>
  pending.kind === "row" ? [pending.id] : pending.ids

/** Who stops getting data when these connections go. */
export function deleteImpact(connections: Connection[]) {
  const linked = connections.flatMap((connection) =>
    connection.datasets.filter((dataset) => dataset.linked)
  )
  const consumers = [
    ...new Set(linked.flatMap((dataset) => dataset.consumers ?? [])),
  ]
  return { linked: linked.length, consumers }
}

export function DeleteConnectionsDialog({
  open,
  onOpenChange,
  pending,
  focusTargetRef,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Kept while the dialog closes, so the exit animation keeps its copy. */
  pending: PendingDelete | null
  /** Set by a confirm to the neighbour's trigger; read once on close. */
  focusTargetRef: RefObject<HTMLElement | null>
  onConfirm: () => void
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        size="sm"
        className={CRISP_CENTER}
        finalFocus={() => {
          // A confirm sets a neighbour's trigger; Cancel falls back to the opener.
          const node = focusTargetRef.current ?? pending?.origin
          focusTargetRef.current = null
          return node?.isConnected ? node : true
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {pending?.kind === "bulk"
              ? `删除 ${pending.ids.length} 个连接？`
              : "删除连接？"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {pending?.kind === "bulk" ? (
              <>
                <span className="font-medium text-foreground">
                  {pending.ids.length} 个连接
                </span>{" "}
                及其凭据将被删除，{" "}
                {plural(pending.linked, "linked dataset")} 将停止同步。
              </>
            ) : pending ? (
              <>
                <span className="font-medium text-foreground">
                  {pending.name}
                </span>{" "}
                及其凭据将被删除，{" "}
                {plural(pending.linked, "linked dataset")} 将停止同步
                {pending.consumers.length > 0
                  ? `。仍在使用的数据消费者包括 ${consumerSentence(pending.consumers)}。`
                  : "."}
              </>
            ) : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            {pending?.kind === "bulk" ? "全部删除" : "删除"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

// ── Unlink a dataset something still reads ──

export type PendingUnlink = {
  connectionId: string
  datasetId: string
  name: string
  consumers: ConsumerId[]
  origin: HTMLElement | null
}

export function UnlinkDatasetDialog({
  open,
  onOpenChange,
  pending,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  pending: PendingUnlink | null
  onConfirm: () => void
}) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent
        size="sm"
        className={CRISP_CENTER}
        finalFocus={() =>
          pending?.origin?.isConnected ? pending.origin : true
        }
      >
        <AlertDialogHeader>
          <AlertDialogTitle>取消关联数据集？</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="font-mono font-medium text-foreground">
              {pending?.name}
            </span>{" "}
            将停止同步，{" "}
            {pending ? consumerSentence(pending.consumers) : ""}{" "}
            从下次运行起将读取旧数据。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>取消</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            取消关联
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

// ── Rotate a secret or renew an authorization ──

function CredentialForm({
  connection,
  onRotate,
  onRenew,
}: {
  connection: Connection
  onRotate: (id: string, secret: string) => void
  onRenew: (id: string) => void
}) {
  const auth = AUTH_KINDS[connection.credential.kind]
  const schema = useMemo(() => credentialSchema(auth.secret), [auth.secret])
  const form = useForm({
    resolver: zodResolver(schema),
    defaultValues: { secret: "" },
  })
  const failing = connection.health === "failing"

  /** A grant has nothing to fill in, so Renew skips the form's check. */
  function renew(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    onRenew(connection.id)
  }

  function rotate(values: CredentialValues) {
    onRotate(connection.id, values.secret)
  }

  return (
    <form
      noValidate
      onSubmit={auth.renewable ? renew : form.handleSubmit(rotate)}
      className="flex flex-col gap-6"
    >
      <DialogHeader>
        <DialogTitle>
          {auth.renewable ? "续期授权" : "轮换凭据"}
        </DialogTitle>
        <DialogDescription>
          {auth.renewable
            ? `为 ${connection.name} 重新进行 ${auth.label} 授权。`
            : `替换 ${connection.name} 使用的${auth.secret}。`}
        </DialogDescription>
      </DialogHeader>

      {auth.renewable ? (
        <dl className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
          <dt className="text-muted-foreground">授权给</dt>
          <dd className="min-w-0 truncate">
            {connection.credential.principal}
          </dd>
          <dt className="text-muted-foreground">上次授权</dt>
          <dd className="tabular-nums">
            {formatDay(connection.credential.rotatedAt)}
          </dd>
          <dt className="text-muted-foreground">有效期</dt>
          <dd>{RENEW_DAYS} 天（续期后）</dd>
        </dl>
      ) : (
        <FieldGroup>
          <Controller
            name="secret"
            control={form.control}
            render={({ field, fieldState }) => (
              <Field data-invalid={fieldState.invalid}>
                <FieldLabel htmlFor="devops-6-secret">
                  新建 {auth.secret}
                </FieldLabel>
                <Input
                  {...field}
                  id="devops-6-secret"
                  type="password"
                  aria-invalid={fieldState.invalid}
                  aria-describedby={
                    fieldState.invalid ? "devops-6-secret-error" : undefined
                  }
                  autoComplete="new-password"
                  spellCheck={false}
                  className="font-mono"
                />
                {fieldState.invalid ? (
                  <FieldError
                    id="devops-6-secret-error"
                    errors={[fieldState.error]}
                  />
                ) : (
                  <FieldDescription>
                    保存在 {VAULT_NAME}，此处仅显示末四位。
                  </FieldDescription>
                )}
              </Field>
            )}
          />
        </FieldGroup>
      )}

      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          取消
        </DialogClose>
        <Button type="submit">
          {auth.renewable ? UI_ICONS.sync : UI_ICONS.key}
          {auth.renewable ? "续期" : failing ? "重新连接" : "轮换"}
        </Button>
      </DialogFooter>
    </form>
  )
}

export function CredentialDialog({
  connection,
  open,
  onOpenChange,
  resolveReturnFocus,
  onRotate,
  onRenew,
}: {
  /** Kept while the dialog closes, so the exit keeps its copy. */
  connection: Connection | null
  open: boolean
  onOpenChange: (open: boolean) => void
  /** The opener, or a surviving neighbour when a fix removed the opener's row. */
  resolveReturnFocus: () => HTMLElement | null
  onRotate: (id: string, secret: string) => void
  onRenew: (id: string) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(CRISP_CENTER, "sm:max-w-md")}
        finalFocus={() => resolveReturnFocus() ?? true}
      >
        {connection ? (
          <CredentialForm
            // The popup unmounts once closed, so no secret survives a close.
            key={connection.id}
            connection={connection}
            onRotate={(id, secret) => {
              onRotate(id, secret)
              onOpenChange(false)
            }}
            onRenew={(id) => {
              onRenew(id)
              onOpenChange(false)
            }}
          />
        ) : (
          <DialogTitle className="sr-only">凭据</DialogTitle>
        )}
      </DialogContent>
    </Dialog>
  )
}
