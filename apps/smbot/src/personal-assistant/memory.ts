import { createHash } from "node:crypto"
import { z } from "zod"
import { TurnError, type Provider } from "./registry.js"

const entry = z.strictObject({
  text: z.string().min(1).max(4096),
  paused: z.boolean(),
  scope: z.string().trim().min(1).max(64).optional(),
})
export const edits = z.array(entry).max(64)
export const memories = z.array(entry.extend({ source: z.enum(["member", "assistant"]) })).max(64)
type Items = z.infer<typeof memories>
type Store = { memory: string; memories?: Items }

// Legacy documents contain free-form, possibly multiline text. Preserve it verbatim.
export function items(doc: Store): Items {
  return doc.memories ?? (doc.memory ? [{ text: doc.memory, paused: false, source: "member" }] : [])
}

export function activeMemory(doc: Store) {
  return items(doc)
    .filter((item) => !item.paused)
    .map((item) => item.text)
    .join("\n")
}

// Scoped exceptions are useful only when every marker is present in the current
// request. Never widen a scope to make a remote candidate fit.
export function eligibleMemories(doc: Store, query: string) {
  if (/(?:这次|本次|这一版)(?:请)?(?:不用|忽略|不要用)(?:之前的|以往的|已保存的)?(?:个人)?偏好/u.test(query)) return []
  return items(doc).filter(
    (item) => !item.paused && (!item.scope || item.scope.split(/\s+/u).every((term) => query.includes(term))),
  )
}

export function contextualMemory(doc: Store, query: string, hits: string[] = []) {
  const matched = eligibleMemories(doc, query)
  const rank = (text: string) => (hits.includes(text) ? hits.indexOf(text) : hits.length)
  return matched
    .sort((a, b) => Number(!!b.scope) - Number(!!a.scope) || rank(a.text) - rank(b.text))
    .map((item) => (item.scope ? "仅适用于「" + item.scope + "」，优先于通用偏好：" + item.text : item.text))
    .join("\n")
}

function validate(next: Items) {
  if (next.length > 64 || next.map((item) => item.text).join("\n").length > 4096)
    throw new TurnError("长期记忆已满，请先整理设置中的记忆。")
  const unique = new Set(next.map((item) => item.text.trim()))
  if (unique.has("") || unique.size !== next.length) throw new TurnError("请移除空白或重复的记忆。")
  return next
}

export function editMemory(doc: Store, input: z.infer<typeof edits> | string) {
  if (typeof input === "string" && input === activeMemory(doc)) return
  const old = items(doc)
  const changes: z.infer<typeof edits> =
    typeof input === "string"
      ? [...old.filter((item) => item.paused), ...(input ? [{ text: input, paused: false }] : [])]
      : input
  doc.memories = validate(
    changes.map(({ text, paused, scope }) => ({
      text,
      paused,
      ...(scope ? { scope } : {}),
      source: old.find((item) => item.text === text)?.source ?? "member",
    })),
  )
  doc.memory = ""
}

export function memoryProvider(doc: Store): Provider {
  const data = z.strictObject({ preference: z.string().trim().min(1).max(512) })
  function propose(args: unknown) {
    const { preference } = data.parse(args)
    const old = items(doc)
    const previous = old.find((item) => item.text.trim() === preference)
    if (previous?.paused) throw new TurnError("这条记忆已暂停，可在设置中恢复。")
    const next = previous ? old : validate([...old, { text: preference, source: "assistant", paused: false }])
    return { preference, next }
  }
  return {
    id: "memory",
    version: "2",
    allowed: () => true,
    tools: [
      {
        name: "remember",
        description: "提议一条本人长期偏好。只有本人确认后才会跨会话使用。不记录凭据、文件、工具结果或项目授权。",
        parameters: {
          type: "object",
          properties: { preference: { type: "string" } },
          required: ["preference"],
          additionalProperties: false,
        },
        effect: "write",
        propose(args) {
          const { preference, next } = propose(args)
          const binding = createHash("sha256").update(JSON.stringify(next)).digest("hex")
          return { preview: "记住偏好「" + preference + "」", target: "memory", binding }
        },
      },
    ],
    commit(plan) {
      doc.memories = propose(plan.steps[0]!.args).next
      doc.memory = ""
      return "已保存长期记忆，可在设置中修改、暂停或删除。"
    },
  }
}
