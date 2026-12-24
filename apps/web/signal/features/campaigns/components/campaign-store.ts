import { useCallback, useMemo, useRef, useState } from "react"
import { type DataGridRowStatus } from "../../../components/reui/data-grid/data-grid"

import {
  applyDraft,
  campaignFromDraft,
  CAMPAIGNS,
  type Campaign,
  type CampaignDraft,
  type CampaignStatus,
} from "./data"

interface CampaignStore {
  rows: Campaign[]
  rowsById: Map<string, Campaign>
  /** This session's writes, tinted in the grid: new rows and edited rows. */
  marks: Record<string, DataGridRowStatus>
  create: (draft: CampaignDraft) => { campaign: Campaign; undo: () => void }
  update: (
    id: string,
    draft: CampaignDraft
  ) => { campaign: Campaign; undo: () => void } | null
  setStatus: (
    ids: string[],
    status: CampaignStatus
  ) => { changed: Campaign[]; undo: () => void }
  remove: (ids: string[]) => { removed: Campaign[]; undo: () => void }
}

export function useCampaignStore(): CampaignStore {
  // BACKEND: load the campaigns from your API; the add, edit and delete below are the writes to send it.
  const [rows, setRows] = useState<Campaign[]>(CAMPAIGNS)
  // Writes chain within one handler, so each reads the newest rows, not render's.
  const latest = useRef(rows)
  const nextIndex = useRef(CAMPAIGNS.length)
  const [marks, setMarks] = useState<Record<string, DataGridRowStatus>>({})
  // Read through a ref so the write callbacks, and the row actions built on
  // them, keep one identity for the whole session.
  const latestMarks = useRef(marks)

  const mark = useCallback(
    (id: string, status: DataGridRowStatus | undefined) => {
      const next = { ...latestMarks.current }
      if (status) next[id] = status
      else delete next[id]
      latestMarks.current = next
      setMarks(next)
    },
    []
  )

  const commit = useCallback((next: Campaign[]) => {
    latest.current = next
    setRows(next)
  }, [])

  const replaceWhere = useCallback(
    (byId: Map<string, Campaign>) =>
      commit(latest.current.map((row) => byId.get(row.id) ?? row)),
    [commit]
  )

  const create = useCallback<CampaignStore["create"]>(
    (draft) => {
      const campaign = campaignFromDraft(draft, nextIndex.current)
      nextIndex.current += 1
      commit([campaign, ...latest.current])
      mark(campaign.id, "new")
      return {
        campaign,
        undo: () => {
          commit(latest.current.filter((row) => row.id !== campaign.id))
          mark(campaign.id, undefined)
        },
      }
    },
    [commit, mark]
  )

  const update = useCallback<CampaignStore["update"]>(
    (id, draft) => {
      const before = latest.current.find((row) => row.id === id)
      if (!before) return null
      const campaign = applyDraft(before, draft)
      const previousMark = latestMarks.current[id]
      replaceWhere(new Map([[id, campaign]]))
      // A row made this session stays "new" through its edits.
      if (previousMark !== "new") mark(id, "dirty")
      return {
        campaign,
        undo: () => {
          replaceWhere(new Map([[id, before]]))
          mark(id, previousMark)
        },
      }
    },
    [replaceWhere, mark]
  )

  const setStatus = useCallback<CampaignStore["setStatus"]>(
    (ids, status) => {
      const wanted = new Set(ids)
      const before = latest.current.filter(
        (row) => wanted.has(row.id) && row.status !== status
      )
      replaceWhere(new Map(before.map((row) => [row.id, { ...row, status }])))
      return {
        changed: before,
        undo: () => replaceWhere(new Map(before.map((row) => [row.id, row]))),
      }
    },
    [replaceWhere]
  )

  const remove = useCallback<CampaignStore["remove"]>(
    (ids) => {
      const wanted = new Set(ids)
      const removed = latest.current
        .map((row, index) => ({ row, index }))
        .filter(({ row }) => wanted.has(row.id))
      commit(latest.current.filter((row) => !wanted.has(row.id)))
      return {
        removed: removed.map(({ row }) => row),
        // Back at their old positions, earliest first so indexes stay true.
        undo: () => {
          const next = [...latest.current]
          for (const { row, index } of removed)
            next.splice(Math.min(index, next.length), 0, row)
          commit(next)
        },
      }
    },
    [commit]
  )

  const rowsById = useMemo(
    () => new Map(rows.map((row) => [row.id, row])),
    [rows]
  )

  return { rows, rowsById, marks, create, update, setStatus, remove }
}
