/**
 * The connection sheet and the two confirms it opens. They lived inside the
 * block's All Connections grid (data-grid-view.tsx); Home shows Campaign
 * Performance in that place, so they mount here on their own and the stat
 * cards and Needs Attention still open the sheet. The sheet steps through the
 * scoped connections in triage order, the order the grid showed by default.
 */
import { useRef, useState, type RefObject } from "react"

import {
  DeleteConnectionsDialog,
  deleteImpact,
  pendingIds,
  UnlinkDatasetDialog,
  type PendingDelete,
  type PendingUnlink,
} from "./connection-dialogs"
import { ConnectionSheet, type SheetState } from "./connection-sheet"
import { type ConnectionStore } from "./connection-store"
import { type Connection, type Dataset } from "./data"

export function ConnectionOverlays({
  connections,
  allConnections,
  store,
  sheet,
  onSheetChange,
  onCloseSheet,
  onCredential,
  returnFocusRef,
  onReturnFocusChange,
}: {
  /** The scoped list in triage order: what the sheet steps through. */
  connections: Connection[]
  /** Every connection, so the sheet keeps its record outside the current scope. */
  allConnections: Connection[]
  store: ConnectionStore
  sheet: SheetState
  onSheetChange: (patch: Partial<SheetState>) => void
  onCloseSheet: () => void
  onCredential: (connection: Connection, origin: HTMLElement) => void
  /** Read by the sheet's finalFocus; openers set it through onReturnFocusChange. */
  returnFocusRef: RefObject<HTMLElement | null>
  onReturnFocusChange: (node: HTMLElement | null) => void
}) {
  const {
    syncNow,
    setPaused,
    setLinked,
    acceptDrift,
    refreshSchema,
    duplicate,
    remove,
    update,
  } = store

  // Dialogs keep their last record while they close, so the exit stays intact.
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null)
  const [unlinkOpen, setUnlinkOpen] = useState(false)
  const [pendingUnlink, setPendingUnlink] = useState<PendingUnlink | null>(null)
  // No grid row to land on after a delete, so the confirm falls back to the
  // element that opened the sheet.
  const focusTargetRef = useRef<HTMLElement | null>(null)

  const orderedIds = connections.map((connection) => connection.id)

  function stepTo(index: number) {
    const id = orderedIds[index]
    if (!id) return
    onSheetChange({ connectionId: id, datasetId: null })
  }

  function requestDelete(connection: Connection, origin: HTMLElement | null) {
    const impact = deleteImpact([connection])
    setPendingDelete({
      kind: "row",
      id: connection.id,
      name: connection.name,
      linked: impact.linked,
      consumers: impact.consumers,
      origin,
    })
    setDeleteOpen(true)
  }

  function handleConfirmDelete() {
    if (!pendingDelete) return
    const ids = pendingIds(pendingDelete)
    if (sheet.open && ids.includes(sheet.connectionId)) {
      // The confirm's finalFocus places focus; the closing sheet stays out of it.
      onReturnFocusChange(null)
      onCloseSheet()
    }
    remove(ids)
    setDeleteOpen(false)
  }

  /** Linking is instant; unlinking something a job still reads confirms first. */
  function handleToggleDataset(
    connection: Connection,
    dataset: Dataset,
    linked: boolean,
    origin: HTMLElement | null
  ) {
    const consumers = dataset.consumers ?? []
    if (!linked && consumers.length > 0) {
      setPendingUnlink({
        connectionId: connection.id,
        datasetId: dataset.id,
        name: dataset.name,
        consumers,
        origin,
      })
      setUnlinkOpen(true)
      return
    }
    setLinked(connection.id, [dataset.id], linked)
  }

  const sheetConnection =
    allConnections.find((connection) => connection.id === sheet.connectionId) ??
    null
  const sheetIndex = sheetConnection
    ? orderedIds.indexOf(sheetConnection.id)
    : -1
  const takenNames = allConnections
    .filter((connection) => connection.id !== sheet.connectionId)
    .map((connection) => connection.name)

  return (
    <>
      <ConnectionSheet
        connection={sheetConnection}
        takenNames={takenNames}
        open={sheet.open}
        tab={sheet.tab}
        datasetId={sheet.datasetId}
        position={
          sheetIndex >= 0
            ? { index: sheetIndex, total: orderedIds.length }
            : null
        }
        returnFocusRef={returnFocusRef}
        onTabChange={(next) => onSheetChange({ tab: next })}
        onDatasetChange={(datasetId) => onSheetChange({ datasetId })}
        onStep={(direction) => stepTo(sheetIndex + direction)}
        onClose={onCloseSheet}
        onSync={(connection) => syncNow([connection.id])}
        onPausedToggle={(connection) =>
          setPaused([connection.id], !connection.paused)
        }
        onCredential={onCredential}
        onToggleDataset={handleToggleDataset}
        onAcceptDrift={(connection, dataset) =>
          acceptDrift(connection.id, dataset.id)
        }
        onRefreshSchema={(connection) => {
          const found = refreshSchema(connection.id)
          if (found) onSheetChange({ tab: "datasets" })
        }}
        onDuplicate={(id) => {
          const copyId = duplicate(id)
          if (!copyId) return
          onSheetChange({
            connectionId: copyId,
            tab: "settings",
            datasetId: null,
          })
        }}
        onDelete={(connection) => {
          // The sheet closes first, then the shared confirm opens and owns
          // focus; Cancel hands it back to whatever opened the sheet.
          const origin = returnFocusRef.current
          onReturnFocusChange(null)
          onCloseSheet()
          requestDelete(connection, origin)
        }}
        onSave={update}
      />

      <DeleteConnectionsDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        pending={pendingDelete}
        focusTargetRef={focusTargetRef}
        onConfirm={handleConfirmDelete}
      />

      <UnlinkDatasetDialog
        open={unlinkOpen}
        onOpenChange={setUnlinkOpen}
        pending={pendingUnlink}
        onConfirm={() => {
          if (pendingUnlink) {
            setLinked(
              pendingUnlink.connectionId,
              [pendingUnlink.datasetId],
              false
            )
          }
          setUnlinkOpen(false)
        }}
      />
    </>
  )
}
