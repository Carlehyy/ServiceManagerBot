import { outputs } from "./deliveries.js"
import { employeeSteps } from "./employee-steps.js"
import { createHash } from "node:crypto"
import { z } from "zod"
import { ACP_MODEL_ID } from "./launch.js"
import { ACP_ELICITATION_MAX_FIELDS, ACP_ELICITATION_MAX_OPTIONS, ACP_MAX_REPLY_CHARS } from "./stdio.js"

// The initial deadline still bounds queueing and setup on every daemon version.
export const EMPLOYEE_IDLE_MS = 60 * 60_000
export const TURN_RECOVERY_MS = 23 * 3600_000

// Keep the 0.8 binding format, including both owners. A local grant must match this exact scope.
export function nativeTurnScope(
  conversationId: string, ownerId: number, agentOwnerId: number, agentId: string,
  hostId: string, generation: number, preset: string, cwd: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([conversationId, ownerId, agentOwnerId, agentId, hostId, generation, preset, cwd]))
    .digest("hex")
}

// Only cumulative snapshots cross this channel. A gap in seq needs no delta replay.
export const personalIdentity = z.strictObject({
  ownerId: z.int().positive(), agentId: z.string().min(1).max(512), hostId: z.string().min(1).max(512),
})
const key = { id: z.uuid(), scope: z.string().regex(/^[a-f0-9]{64}$/) }
const visibleText = z.string().min(1).max(65536).refine(s => !!s.trim() && !s.includes("\0"))
const opaque = z.string().regex(/^[a-f0-9]{64}$/)
const inputs = z
  .array(z.strictObject({ key: opaque, text: visibleText }))
  .max(128)
  .refine(
    (items) =>
      new Set(items.map((item) => item.key)).size === items.length &&
      Buffer.byteLength(JSON.stringify(items)) <= 256 * 1024,
  )
export type CodexInputs = z.infer<typeof inputs>
export const liveTurn = z
  .strictObject({
    turn: opaque,
    replyId: z.uuid().optional(),
    inputs,
    pending: inputs.optional(),
    preview: visibleText.optional(),
    steer: z.boolean(),
    paused: z.literal(true).optional(),
  })
  .refine((v) => v.paused
    ? !v.steer && !v.replyId && !v.inputs.length && !!v.pending?.length && !v.preview
    : !!v.replyId || !!v.inputs.length)
export type LiveTurn = z.infer<typeof liveTurn>
export const codexSteer = z.strictObject({
  preset: z.enum(["deepseek","zcode"]).optional(),
  scope: opaque,
  turn: opaque,
  revision: z.uuid(),
  request: z.string().regex(/^[\w-]{8,100}$/),
  action: z.enum(["steer", "queue", "remove", "interrupt"]).optional(),
  item: opaque.optional(),
  text: visibleText.max(13000).refine((s) => !s.trimStart().startsWith("<send_user_message_question_reply>")),
  generation: z.int().positive(),
  agentName: z.string().min(1).max(512),
})
export type CodexSteer = z.infer<typeof codexSteer>
export const desktopPair = z
  .strictObject({
    id: z.uuid(),
    question: visibleText,
    answer: visibleText,
    additions: inputs.optional(),
    outcome: z.enum(["failed", "interrupted"]).optional(),
  })
  .refine((p) => Buffer.byteLength(JSON.stringify(p)) <= 192 * 1024)
export type DesktopPair = z.infer<typeof desktopPair>
export const sessionCheck = z.strictObject({
  t: z.literal("session.check"), ...key, ...personalIdentity.shape,
  align: z.literal(true).optional(), agentName: z.string().min(1).max(512).optional(),
  detail: z.literal(true).optional(), live: z.literal(true).optional(),
  mirror: z.strictObject({ revision: z.uuid(), ack: z.uuid().optional() }).optional(),
  preset: z.enum(["codex", "deepseek", "zcode"]), conversationId: z.uuid(), cwd: z.string().min(1).max(4096),
})
export type SessionCheck = z.infer<typeof sessionCheck>
export const sessionState = z.strictObject({
  t: z.literal("session.state"), ...key,
  state: z.enum(["background", "ready", "desktop", "offline", "changed", "uncertain", "platform", "checking"]),
  reason: z.enum(["running", "approval", "input", "queued", "visible", "writer", "directory", "syncing", "history"]).optional(),
  aligned: z.literal(true).optional(),
  pair: desktopPair.optional(),
  live: liveTurn.optional(),
  settled: z.strictObject({ replyId: z.uuid(), inputs }).optional(),

}).refine(s => {
  if (s.aligned && (s.state !== "ready" || s.pair || s.settled || s.live || s.reason)) return false
  if (s.live?.paused) return s.state==="desktop" && s.reason==="queued" && !s.pair
  if (s.live && (!(s.state === "desktop" || s.state === "platform") || !["running","input","approval"].includes(s.reason ?? "") ||
    s.live.steer && s.reason !== "running" || (s.state === "platform") !== !!s.live.replyId)) return false
  if (s.settled && !s.pair && s.state !== "ready" && s.state !== "desktop") return false
  if (s.live) return !s.pair
  if (s.reason === "syncing") return s.state === "changed" && !!s.pair
  if (s.pair) return false
  if (s.reason === "directory" || s.reason === "history") return s.state === "changed"
  return !s.reason || s.state === "desktop"
})
export type SessionState = z.infer<typeof sessionState>
const seq = z.int().nonnegative()
const requestId = z.union([z.string().max(1024), z.int()])
const scalar = z.union([z.string(), z.boolean(), z.number(), z.array(z.string())])
const field = z.object({
  name: z
    .string()
    .min(1)
    .max(200)
    .refine((n) => !["__proto__", "constructor", "prototype"].includes(n)),
  type: z.enum(["string", "boolean", "number", "integer", "array"]),
  required: z.boolean(),
  title: z.string().optional(),
  description: z.string().optional(),
  options: z
    .array(z.object({ value: z.string(), title: z.string(), description: z.string().optional() }))
    .max(ACP_ELICITATION_MAX_OPTIONS)
    .optional(),
  format: z.enum(["email", "uri", "date", "date-time"]).optional(),
  pattern: z.string().optional(),
  minLength: seq.optional(),
  maxLength: seq.optional(),
  minItems: seq.optional(),
  maxItems: seq.optional(),
  minimum: z.number().optional(),
  maximum: z.number().optional(),
  default: scalar.optional(),
})
// Only authenticated start/sync frames may renew execution.
export const TURN_LEASE_MS = 5 * 60_000
export const TURN_GRACE_MS = 15 * 60_000
const execution = { ...key, generation: z.int().positive().optional(), turnSession: z.uuid().optional() }
const grant = { grantAt: z.int().positive().optional() }
export const turnCommand = z.discriminatedUnion("t", [
  z.object({
    ...execution, ...grant,
    t: z.literal("turn.start"),
    recoverable: z.literal(true).optional(),
    resumeSeq: z.int().positive().optional(),
    deadline: seq,
    renewOnActivity: z.literal(true).optional(),
    monitorCommands: z.literal(true).optional(),
    cwd: z.string().max(4096),
    preset: z.string().max(64),
    planOnly: z.literal(true).optional(),
    reportFiles: z.literal(true).optional(),
    reportSteps: z.literal(true).optional(),
    // Preserve platform control across turns even before the owner selects a non-default effort.
    syncedSettings: z.literal(true).optional(),
    codexLive: z.literal(true).optional(),
    desktopLive: z.literal(true).optional(),
    desktopAutoSync: z.literal(true).optional(),
    codexAutoSync: z.literal(true).optional(),
    platformControls: z.literal(true).optional(),
    thought: z.string().regex(/^[a-zA-Z0-9_.:-]{1,100}$/).optional(),
    model: z.string().max(200).optional(),
    text: z.string().max(13000),
    history: z.string().max(24000),
    required: z.boolean(),
    // Server-derived identity only. No permission setting is accepted from the network.
    employee: personalIdentity.extend({ conversationId: z.uuid(), agentOwnerId: z.int().positive() }).optional(),
    ownerSession: personalIdentity.extend({ conversationId: z.uuid() }).optional(),
    personal: personalIdentity.optional(),
    conversationId: z.uuid().optional(),
    codexOwner: z.strictObject({ conversationId: z.uuid(), agentName: z.string().min(1).max(512) }).optional(),
  }).refine(f => (!f.resumeSeq || f.recoverable) && (!f.recoverable || (!!f.generation && !!f.employee && !!f.grantAt))),
  z.object({ ...execution, t: z.literal("turn.ack"), seq }),
  z.object({ ...execution, t: z.literal("turn.sync"), ...grant, seq }),
  z.object({ ...execution, t: z.literal("turn.cancel") }),
  z.object({ ...execution, t: z.literal("turn.answer"), requestId, action: z.enum(["decline", "cancel"]).optional(), content: z.record(z.string(), scalar) }),
])
// The execution receipt is taken after session/load, model, effort and mode
// selection. A catalog probe is never evidence about a resumed session.
export const turnSelection = z.object({
  model: z.string().regex(ACP_MODEL_ID),
  thought: z.string().regex(/^[a-zA-Z0-9_.:-]{1,100}$/).optional(),
})
export const turnState = z.object({
  ...execution,
  stop: z.enum(["pending", "not_started", "cancelled", "exited", "unconfirmed"]).optional(),
  t: z.literal("turn.state"),
  seq,
  status: z.enum(["running", "complete", "failed", "interrupted", "missing"]),
  // Server-clock time of actual work. Replaying a snapshot never changes it.
  activityAt: seq.optional(),
  // A fresh check of a quiet command is not new output or work.
  quietCommandAt: seq.optional(),
  queued: z.literal(true).optional(),
  recovery: z.enum(["ready", "reading"]).optional(),
  text: z.string().max(ACP_MAX_REPLY_CHARS + 128),
  error: z.string().max(100).optional(),
  steps: employeeSteps.optional(),
  outputs: outputs.optional(),
  usage: z.object({ used: seq, size: z.int().positive() }).optional(),
  bound: z.boolean().optional(),
  codexAutoSync: z.literal(true).optional(),
  selection: turnSelection.optional(),
  desktop: z.literal(true).optional(),
  desktopAutoSync: z.literal(true).optional(),
  denials: seq.optional(),
  formNotes: z.array(z.object({
    kind: z.enum(["expired", "limits", "secret", "capacity"]), id: requestId,
    questions: z.array(z.string().max(2000)).max(10).optional(),
  })).max(12).optional(),
  answeredRequestId: requestId.optional(),
  droppedAnswer: z.literal(true).optional(),
  ask: z
    .object({ id: requestId, codexAsync: z.literal(true).optional(), message: z.string().max(2000),
      fields: z.array(field).max(ACP_ELICITATION_MAX_FIELDS * 2) })
    .refine(ask => ask.fields.length <= ACP_ELICITATION_MAX_FIELDS || (ask.codexAsync &&
      ask.fields.filter(f => !/^question_[0-9]+_note$/.test(f.name) ||
        !ask.fields.some(main => main.name + "_note" === f.name && main.options?.length)).length <= ACP_ELICITATION_MAX_FIELDS))
    .optional(),
}).refine(state => !state.recovery || (!!state.generation && state.status === "running" && !state.stop && !state.ask &&
  (state.recovery === "ready" ? !!state.queued && !state.text : !state.queued)))
  .refine(state => !state.stop || (state.generation !== undefined &&
  (state.stop === "pending" ? state.status === "running" : state.status === "interrupted")))
export type TurnCommand = z.infer<typeof turnCommand>
export type TurnStart = Extract<TurnCommand, { t: "turn.start" }>
export type TurnState = z.infer<typeof turnState>


// Stable across time offsets and link replacement. Reconstruct the original
// request from the platform's conversation, never from the native transcript.
export function turnRequestDigest(frame: TurnStart) {
  const f = turnCommand.parse(frame) as TurnStart
  const { grantAt, deadline, turnSession, resumeSeq, ...body } = f
  return createHash("sha256").update(JSON.stringify(body)).digest("hex")
}
