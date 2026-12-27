import { matchingMethod, type Learned } from "./learning.js"
import { contextualMemory, eligibleMemories } from "./memory.js"
import type { Hindsight } from "./hindsight.js"

// Online and offline paths share filtering, ranking and trigger decisions.
// No executor, writable provider or model is available at this boundary.
export function personalization(
  state: Parameters<typeof contextualMemory>[0] & { learned?: Learned[] },
  text: string,
  task: string | undefined,
  recall: Awaited<ReturnType<Hindsight["recall"]>>,
  ordinary = true,
) {
  const query = [text, task].filter(Boolean).join(" ")
  const local = contextualMemory(state, query)
  const allowed = eligibleMemories(state, query)
  const hits = recall.hits.filter((hit) => allowed.some((item) => item.text === hit))
  const memory = recall.source === "recall" && hits.length ? contextualMemory(state, query, hits) : local
  return {
    memory,
    // Scope labels added for the model include “优先”. They are not
    // user-authored style instructions and must not suppress learned cues.
    memoryText: allowed.map(item => item.text).join("\n"),
    ranked: memory !== local,
    matched: hits.length,
    method: ordinary ? matchingMethod(state.learned ?? [], text) : undefined,
  }
}
