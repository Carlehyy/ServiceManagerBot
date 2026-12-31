"use client"

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { cn } from "cn"

import { Spinner } from "../../../components/ui/spinner"
import { TooltipProvider } from "../../../components/ui/tooltip"

import { AttentionList } from "./attention-list"
import { type SheetState } from "./connection-sheet"
import { useConnectionStore } from "./connection-store"
import {
  setConnectionsScope,
  useConnectionsScope,
  useConnectRequests,
} from "./connections-controls"
import { ConnectionsHeader } from "./connections-header"
import {
  linkedOf,
  plural,
  triageOrder,
  type Connection,
  type IntegrationId,
  type NewConnectionInput,
  type SheetTab,
} from "./data"
import { StatCards } from "./stat-cards"
import { SyncActivity } from "./sync-activity"

// The dashboard can render before the forms, validators and dataset editor.
const ConnectionOverlays = lazy(() =>
  import("./connection-overlays").then((m) => ({ default: m.ConnectionOverlays }))
)
const NewConnectionSheet = lazy(() =>
  import("./new-connection-sheet").then((m) => ({ default: m.NewConnectionSheet }))
)
const CredentialDialog = lazy(() =>
  import("./connection-dialogs").then((m) => ({ default: m.CredentialDialog }))
)

const loading = <Spinner className="fixed left-1/2 top-1/2" aria-label="正在加载连接详情" />

/**
 * `children` takes the place of the block's All Connections grid, under Sync
 * Activity and Needs Attention; Home puts Campaign Performance there. As a
 * function it receives every connection as the store holds it now, so what
 * sits there can follow a sync, a pause, a rotated key or a new connection.
 * The grid's connection sheet and confirms stay, in ConnectionOverlays.
 */
export function Connections({
  children,
  heading = true,
  actions = true,
  fullWidth = false,
  className,
}: {
  children?: ReactNode | ((connections: Connection[]) => ReactNode)
  /** false drops the block's title row; its controls stay, as the column's
   *  first row, unless `actions` is false too. */
  heading?: boolean
  /** false leaves the scope select and Connect Source to ConnectionsActions
   *  rendered elsewhere; Home puts them in the shell's header. They share
   *  state through connections-controls.ts. */
  actions?: boolean
  /** Drops the block's 1320px cap so the page fills its container. */
  fullWidth?: boolean
  /** Merged onto the root, whose `min-h-svh` makes the block a page of its
   *  own; inside a shell, `min-h-0` lets it end with its content. */
  className?: string
}) {
  const store = useConnectionStore()
  const { create, renewAuthorization, rotateCredential, setPaused, syncNow } =
    store
  const scope = useConnectionsScope()
  // A Connections mounted afresh starts on every environment, as it did when
  // the scope was its own state.
  useEffect(() => () => setConnectionsScope("all"), [])
  // Mount on first use and retain the closed state for exit motion and focus return.
  const [sheet, setSheet] = useState<SheetState>()
  const [newOpen, setNewOpen] = useState<boolean>()
  const [credential, setCredential] = useState<{
    id: string | null
    open: boolean
  }>({ id: null, open: false })
  // Where focus returns when each overlay closes.
  const returnFocusRef = useRef<HTMLElement | null>(null)
  const newReturnRef = useRef<HTMLElement | null>(null)
  const credentialReturn = useRef<{
    origin: HTMLElement | null
    fallback?: () => HTMLElement | null
  }>({ origin: null })

  const scoped = useMemo(
    () =>
      scope === "all"
        ? store.connections
        : store.connections.filter(
            (connection) => connection.environment === scope
          ),
    [scope, store.connections]
  )
  const triaged = useMemo(() => triageOrder(scoped), [scoped])
  // By health, not status: a failing connection mid-sync is still failing.
  const failing = scoped.filter(
    (connection) => connection.health === "failing"
  ).length
  const linked = scoped.reduce(
    (sum, connection) => sum + linkedOf(connection).length,
    0
  )
  const counts = useMemo(() => {
    const map = new Map<IntegrationId, number>()
    for (const connection of store.connections)
      map.set(
        connection.integration,
        (map.get(connection.integration) ?? 0) + 1
      )
    return map
  }, [store.connections])
  const allNames = useMemo(
    () => store.connections.map((connection) => connection.name),
    [store.connections]
  )

  const handleSheetChange = useCallback(
    (patch: Partial<SheetState>) =>
      setSheet((current) => current && { ...current, ...patch }),
    []
  )
  const closeSheet = useCallback(
    () => setSheet((current) => current && { ...current, open: false }),
    []
  )
  /** Openers outside the grid take focus back to the element that opened. */
  const openConnection = useCallback(
    (id: string, tab: SheetTab, origin: HTMLElement) => {
      returnFocusRef.current = origin
      setSheet({ connectionId: id, tab, open: true, datasetId: null })
    },
    []
  )
  const setReturnFocus = useCallback((node: HTMLElement | null) => {
    returnFocusRef.current = node
  }, [])
  const openNew = useCallback((origin: HTMLElement) => {
    newReturnRef.current = origin
    setNewOpen(true)
  }, [])
  // Connect Source, wherever ConnectionsActions renders it, opens this sheet.
  useConnectRequests(openNew)
  const openCredential = useCallback(
    (
      connection: Connection,
      origin: HTMLElement,
      fallback?: () => HTMLElement | null
    ) => {
      credentialReturn.current = { origin, fallback }
      setCredential({ id: connection.id, open: true })
    },
    []
  )
  const resolveCredentialReturn = useCallback(() => {
    const { origin, fallback } = credentialReturn.current
    if (origin?.isConnected) return origin
    const next = fallback?.() ?? null
    return next?.isConnected ? next : null
  }, [])

  /** "View all connections" has no grid to scroll to, so it opens the sheet
   *  on the first connection in triage order; the sheet steps through the rest. */
  const showAll = useCallback(() => {
    const first = triaged.at(0)
    if (!first) return
    const origin = document.activeElement
    returnFocusRef.current = origin instanceof HTMLElement ? origin : null
    setSheet({
      connectionId: first.id,
      tab: "overview",
      open: true,
      datasetId: null,
    })
  }, [triaged])

  function handleCreate(input: NewConnectionInput) {
    const connection = create(input)
    // A new connection hidden by the environment scope reads as a failed save.
    if (scope !== "all" && scope !== connection.environment)
      setConnectionsScope("all")
  }

  const credentialConnection =
    store.connections.find((connection) => connection.id === credential.id) ??
    null

  const resume = useCallback(
    (ids: string[]) => setPaused(ids, false),
    [setPaused]
  )

  // The page under the overlays, kept as one element while only the overlays'
  // state changes. Opening or closing the connection sheet, Connect Source or
  // a credential dialog re-rendered the cards, both charts, Needs Attention
  // and the whole of `children` (Home's Campaign Performance), a 70 to 110ms
  // frame each time; with the same element React skips them all.
  const page = useMemo(() => {
    const header = (
      <ConnectionsHeader
        failingCount={failing}
        subtitle={`${plural(scoped.length, "connection")}, ${plural(linked, "linked dataset")}`}
        heading={heading}
        actions={actions}
      />
    )

    return (
      <div
        className={cn(
          "flex min-h-svh w-full flex-col bg-background",
          className
        )}
      >
        <div
          className={cn(
            "mx-auto w-full max-w-[1320px] p-4",
            fullWidth && "max-w-none"
          )}
        >
          {/* Content-level header */}
          {heading && header}

          <div className={cn("flex flex-col gap-4", heading && "mt-4")}>
            {!heading && header}
            <StatCards
              connections={scoped}
              onOpenConnection={openConnection}
              onShowAll={showAll}
            />
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <SyncActivity connections={scoped} className="lg:col-span-2" />
              <AttentionList
                connections={triaged}
                onOpenConnection={openConnection}
                onRotate={openCredential}
                onRenew={renewAuthorization}
                onResume={resume}
                onSync={syncNow}
                className="min-w-0"
              />
            </div>
            {typeof children === "function"
              ? children(store.connections)
              : children}
          </div>
        </div>
      </div>
    )
  }, [
    actions,
    children,
    className,
    failing,
    fullWidth,
    heading,
    linked,
    openConnection,
    openCredential,
    renewAuthorization,
    resume,
    scoped,
    showAll,
    store.connections,
    syncNow,
    triaged,
  ])

  return (
    <TooltipProvider>
      {page}

      {sheet && (
        <Suspense fallback={loading}>
          <ConnectionOverlays
            connections={triaged}
            allConnections={store.connections}
            store={store}
            sheet={sheet}
            onSheetChange={handleSheetChange}
            onCloseSheet={closeSheet}
            onCredential={openCredential}
            returnFocusRef={returnFocusRef}
            onReturnFocusChange={setReturnFocus}
          />
        </Suspense>
      )}

      {newOpen !== undefined && (
        <Suspense fallback={loading}>
          <NewConnectionSheet
            open={newOpen}
            onOpenChange={setNewOpen}
            takenNames={allNames}
            counts={counts}
            onCreate={handleCreate}
            returnFocusRef={newReturnRef}
          />
        </Suspense>
      )}

      {credential.id !== null && (
        <Suspense fallback={loading}>
          <CredentialDialog
            connection={credentialConnection}
            open={credential.open}
            onOpenChange={(open) =>
              setCredential((current) => ({ ...current, open }))
            }
            resolveReturnFocus={resolveCredentialReturn}
            onRotate={rotateCredential}
            onRenew={renewAuthorization}
          />
        </Suspense>
      )}
    </TooltipProvider>
  )
}
