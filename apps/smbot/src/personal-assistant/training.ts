import { selectionCurrent } from "../model-config/selection.js"
import { consolidate, reviewPrompt } from "./reflection.js"
import { splitRequest } from "./harness.js"
import { setTimeout as delay } from "node:timers/promises"
import type { z } from "zod"
import type { ModelStorage } from "../model-config/storage.js"
import type { Document } from "../model-config/contract.js"
import { choices, extractMethod } from "./agent.js"
import { extraction, learn } from "./learning.js"
import { Scheduler } from "./scheduler.js"
import { space, type storedSpace } from "./workspace.js"

export function trainingQueue(
  read: (id: number) => z.infer<typeof storedSpace> | undefined,
  catalog: (id: number) => Document,
  spaces: ModelStorage,
  busy: Set<number>,
  previewFetch?: typeof fetch,
) {
  const learner = new Scheduler(1)
  const learning = new Set<number>()
  let closing = false
  // Jobs contain references only. Foreground edits always win. No model call
  // holds the workspace lock and a stale worker can never resurrect a source.
  function train(id: number, owner: string, valid: () => boolean) {
    if (closing || learning.has(id) || busy.has(id) || !valid()) return
    const doc = read(id)
    const pending = doc?.training?.[0]
    if (!pending || !doc || doc.version !== 2 || doc.owner !== owner) return
    const locate = (d: typeof doc) => {
      const messages = d.rooms.find((r) => r.id === pending.room)?.messages
      const index = messages?.findIndex((m) => m.requestId === pending.request) ?? -1
      const answer = messages?.[index]
      return { answer, input: splitRequest(messages?.[index - 1]?.text ?? "").main }
    }
    const { answer, input } = locate(doc)
    learning.add(id)
    const execute = async () => {
      let raw: string | undefined
      try {
        if (
          input &&
          answer?.outcome &&
          (pending.review
            ? !doc.reflectionOff && answer.outcome.reflection === "pending"
            : answer.outcome.feedback === "adopted")
        ) {
          raw = await learner.run(id, pending.request, async (signal) => {
            const config = catalog(id)
            const model = choices(config).find((m) => m.id === pending.model)
            const fresh = read(id)
            if (
              !valid() ||
              !model ||
              !selectionCurrent(config, pending.model, pending.modelRevision) ||
              fresh?.owner !== owner ||
              fresh?.training?.[0]?.request !== pending.request ||
              !!fresh.training[0].review !== !!pending.review ||
              fresh.model !== pending.model
            )
              return
            return extractMethod(
              model,
              pending.review ? reviewPrompt : extraction,
              pending.review
                ? JSON.stringify({ utterance: input })
                : JSON.stringify({ request: input, adopted: answer.text.slice(0, 4096) }),
              AbortSignal.any([signal, AbortSignal.timeout(15000)]),
              previewFetch,
              pending.review ? "反思表达偏好" : "提炼已采用的个人技能",
            )
          })
        }
      } catch {
        /* Report the failed extraction without losing the adopted reply. */
      }
      // Preserve the computed result until the foreground writer releases its
      // lock. A user withdrawal or model change still wins on re-read.
      while (!closing && busy.has(id) && valid()) await delay(100)
      if (closing || !valid()) return
      const next = read(id)
      if (
        !next ||
        next.version !== 2 ||
        next.owner !== owner ||
        next.training?.[0]?.request !== pending.request ||
        !!next.training[0].review !== !!pending.review
      )
        return
      const currentJob = next.training.shift()!
      const target = locate(next).answer?.outcome
      if (currentJob.review) {
        if (target?.reflection === "pending" && !next.reflectionOff) {
          try {
            if (!raw || next.model !== pending.model || !selectionCurrent(catalog(id), pending.model, pending.modelRevision))
              throw Error("stale")
            target.reflection = consolidate(next, currentJob, currentJob.review, input, raw) ? "observed" : "skipped"
          } catch {
            target.reflection = "failed"
          }
        }
      } else if (target?.feedback === "adopted") {
        try {
          if (
            !raw ||
            !input ||
            !answer ||
            next.model !== pending.model ||
            !selectionCurrent(catalog(id), pending.model, pending.modelRevision)
          )
            throw Error("stale")
          learn(next, currentJob, input, answer.text, raw)
          target.learning = next.learned?.some((s) => s.candidate?.source.request === pending.request)
            ? "candidate"
            : next.learned?.some((s) => s.sources.some((src) => src.request === pending.request))
              ? "saved"
              : "skipped"
        } catch {
          target.learning = "failed"
        }
      }
      next.revision++
      if (Buffer.byteLength(JSON.stringify(next)) > 1536 * 1024) {
        const unchanged = space.parse(read(id))
        unchanged.training!.shift()
        const result = locate(unchanged).answer?.outcome
        if (result && currentJob.review) result.reflection = "failed"
        else if (result) result.learning = "failed"
        unchanged.revision++
        spaces.write(id, space.parse(unchanged))
      } else spaces.write(id, space.parse(next))
    }
    void execute()
      .then(() => {
        learning.delete(id)
        if (!closing && !busy.has(id)) train(id, owner, valid)
      })
      .catch(() => learning.delete(id))
  }

  return {
    train,
    close() {
      closing = true
      learner.shutdown()
    },
  }
}
