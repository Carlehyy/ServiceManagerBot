import { z } from "zod"
import type { DaemonRpcMethod } from "./daemon-protocol.js"

// Both endpoints derive the class from the registered method. The sender
// cannot declare a write to be a read or borrow capacity from the control lane.
export type Lane = "control" | "read" | "workspaceRead" | "write" | "workspaceWrite" | "maintenance"
export function commandLane(method: DaemonRpcMethod, params: unknown): Lane {
  const action = params && typeof params === "object" && "action" in params ? params.action : undefined
  switch (method) {
    case "refreshTelemetry": return "control"
    case "inspect": case "listDirs": case "agentConfig": return "read"
    case "computer": {
      const op = params && typeof params === "object" && "op" in params ? params.op : undefined
      if (op === "status" || op === "cancel" || op === "abort") return "control"
      if (op === "list" || op === "read" || op === "stat") return "workspaceRead"
      return op === "system" ? "read" : "workspaceWrite"
    }
    case "workspace": return action === "list" || action === "read" ? "workspaceRead" : "workspaceWrite"
    case "install": return "maintenance"
    default: return "write"
  }
}

export function canDispatch(lane: Lane, active: Iterable<Lane>, parallel: boolean) {
  const used = Array.from(active)
  if (!parallel) return !used.length
  if (lane === "control") return !used.includes("control")
  const work = used.filter(entry => entry !== "control")
  if (lane === "maintenance") return !work.length
  if (work.includes("maintenance")) return false
  if (lane === "workspaceRead" && work.includes("workspaceWrite")) return false
  if (lane === "workspaceWrite" && work.includes("workspaceRead")) return false
  if (lane === "write" || lane === "workspaceWrite") return !work.some(entry => entry === "write" || entry === "workspaceWrite")
  return work.filter(entry => entry === "read" || entry === "workspaceRead").length < 3
}

export const RECEIPT_RETENTION = 24 * 3600_000
export const SYNC_LIMIT = 32
const correlation = { session: z.uuid(), generation: z.int().positive(), queryId: z.uuid() }
export const queryReceipts = z.strictObject({
  t: z.literal("rpc.query"), ...correlation, ids: z.array(z.uuid()).min(1).max(SYNC_LIMIT),
}).refine(row => new Set(row.ids).size === row.ids.length)
const outcome = z.enum(["running", "succeeded", "failed", "unknown", "rejected", "expired"])
export type Outcome = z.infer<typeof outcome>
export const reportReceipts = z.strictObject({
  t: z.literal("rpc.status"), ...correlation,
  results: z.array(z.strictObject({ id: z.uuid(), state: outcome })).min(1).max(SYNC_LIMIT),
})
export type QueryReceipts = z.infer<typeof queryReceipts>
export type ReportReceipts = z.infer<typeof reportReceipts>
