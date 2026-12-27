import { lstatSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { z } from "zod"
import { nativeTurnScope, type TurnStart } from "../../smbot/src/agent/acp/turn-protocol.js"
import { AcpError, ACP_ERROR, type AcpConnection } from "../../smbot/src/agent/acp/stdio.js"

const label = z.string().min(1).max(512)
const grant = z.strictObject({
  nodeId: label,
  ownerId: z.int().positive(),
  hostId: label,
  generation: z.int().positive(),
  agentId: label,
  agentName: label,
  cwd: z.string().min(1).max(4096),
})

interface LocalNode {
  home: string
  nodeId: string
  pairingGeneration?: () => number
}

export function hasCodexGrant({ home, nodeId, pairingGeneration }: LocalNode, frame: Pick<TurnStart, "scope" | "preset" | "codexOwner" | "cwd">) {
  const owner = frame.codexOwner
  if (frame.preset !== "codex" || !owner) return false
  try {
    const file = join(home, "codex-owner.json")
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 16384) return false
    if (process.platform !== "win32" && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)) return false
    const g = grant.parse(JSON.parse(readFileSync(file, "utf8")))
    if (
      pairingGeneration?.() !== g.generation ||
      nodeId !== g.nodeId ||
      owner.agentName !== g.agentName ||
      frame.cwd !== g.cwd
    )
      return false
    if (realpathSync(g.cwd) !== g.cwd && process.platform !== "win32") return false
    return (
      frame.scope ===
      nativeTurnScope(owner.conversationId, g.ownerId, g.ownerId, g.agentId, g.hostId, g.generation, "codex", g.cwd)
    )
  } catch {
    return false
  }
}

// Codex persists thread settings. Never reuse an elevated thread after its local grant goes away.
export function checkCodexOwner(db: DatabaseSync, options: LocalNode, frame: Pick<TurnStart, "scope" | "preset" | "codexOwner" | "cwd">) {
  const pinned = db.prepare("SELECT 1 FROM codex_owner_scopes WHERE scope=?").get(frame.scope)
  if (!hasCodexGrant(options, frame)) {
    if (pinned) throw new AcpError("codex_mode_unavailable")
    return false
  }
  if (!pinned) db.prepare("INSERT INTO codex_owner_scopes VALUES(?)").run(frame.scope)
  return true
}

// This authorizes the ordinary owner path only. Reconstruct both owner slots from
// one ID, and the generation from the local handshake. Never upgrade a session.
export function personalBinding(options: LocalNode, frame: Pick<TurnStart, "scope" | "preset" | "codexOwner" | "cwd" | "personal" | "conversationId">) {
  const { personal, codexOwner, cwd } = frame
  const generation = options.pairingGeneration?.()
  const conversation = frame.preset === "codex" ? codexOwner?.conversationId
    : frame.preset === "zcode" || frame.preset === "deepseek" ? frame.conversationId : undefined
  if (!personal || !conversation || !generation) return false
  const { ownerId, agentId, hostId } = personal
  return frame.scope === nativeTurnScope(conversation, ownerId, ownerId, agentId, hostId, generation, frame.preset, cwd)
}

// Only retry a definite writer conflict on load. No session/new, prompt, or lock manipulation.
export async function loadCodexSession(connection: AcpConnection, id: string, signal: AbortSignal) {
  for (const backoff of [0, 200, 500, 1000]) {
    if (backoff) await delay(backoff + Math.random() * 80, undefined, { signal })
    signal.throwIfAborted()
    try {
      return await connection.loadSession(id, signal)
    } catch (err) {
      if (!(err instanceof AcpError) || err.code !== ACP_ERROR.SESSION_BUSY || err.accepted) throw err
    }
  }
  throw new AcpError("codex_session_busy")
}
