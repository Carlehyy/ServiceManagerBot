import { practiceHint, practicePreview, type PracticeReport } from "./practices.js"
import { styleDeliveries, previewDelivery } from "./reflection.js"
import { limitedDraft, reviewDraft } from "./draft-review.js"
import { leadOf } from "./learning.js"
import { respond } from "./agent.js"
import { intentOf, verifyReply, type FollowUp } from "./harness.js"
import type { Hindsight } from "./hindsight.js"
import { personalization } from "./personalization.js"
import type { Workspace } from "./workspace.js"

type Input = Omit<Parameters<typeof respond>[0], "memory" | "task" | "practice"> & { roomId: string }

// One boundary for context selection, capability restrictions and result
// verification. The caller alone persists the result and executes a delegation.
export async function executeTurn(
  state: Workspace,
  turn: Input,
  index?: Hindsight,
  task?: FollowUp,
  work?: { report: PracticeReport; memberId: number },
) {
  const folder = turn.providers.some(p => p.id === "folder")
  const ordinary = !folder && !turn.report && !turn.file && !turn.explicit && !turn.simulateRateLimit
  const started = performance.now()
  const recall =
    ordinary && index
      ? await index.recall(state, turn.text, turn.signal, task?.text)
      : { source: "local" as const, hits: [] }
  turn.check()
  const elapsed = Math.round(performance.now() - started)
  const { method, memory, memoryText, matched, ranked } = personalization(
    state,
    turn.text,
    task?.text,
    recall,
    ordinary,
  )
  const canAdvise = work && ordinary && !state.reflectionOff && !task && !method && !memory && !turn.skills.length
  const advice = canAdvise && !intentOf(turn.text).mutation ? practiceHint(work.report, turn.text) : undefined
  const suggestions =
    !advice && ordinary && !task && !method && !turn.skills.length && !intentOf(turn.text).mutation
      ? styleDeliveries(state, turn.text, memoryText, turn.roomId)
      : []
  const inferredLead = suggestions.find((s) => s.item.cue === "risk" || s.item.cue === "conclusion")?.item.cue
  const lead = method && !memory && !turn.skills.length ? leadOf(method) : inferredLead
  const skills = [...turn.skills]
  if (method)
    skills.push({ name: method.topic, version: String(method.version), tools: [], instructions: method.instructions })
  const pureDraft = !!method || (!folder && intentOf(turn.text).draft && /起草|草稿|草拟|帮我写/u.test(turn.text))
  const result = await respond({
    ...turn,
    skills,
    lead: lead === "risk" || lead === "conclusion" ? lead : undefined,
    practice: advice,
    recheck: suggestions.some((s) => s.recheck),
    experience: suggestions.map((s) => s.label),
    providers: method ? [] : turn.providers,
    delegates: method ? [] : turn.delegates,
    readOnly: turn.readOnly || (pureDraft && !turn.delivery),
    draftDelivery: pureDraft && !!turn.delivery,
    task: task ? [task.due, task.text].filter(Boolean).join(" ") : undefined,
    memory: turn.simulateRateLimit ? "" : memory,
  })
  turn.check()
  const verified = verifyReply(turn.text, result)
  const outcome = verified.outcome
  if (ordinary && !task && !turn.skills.length && !method && outcome.evidence === "reply" && !result.calls.length)
    verified.text = limitedDraft(turn.text, verified.text)
  const deliveries = outcome.evidence === "reply" && !result.calls.length ? suggestions : []
  if (ordinary && result.plan) {
    const note = previewDelivery(state, result.plan)
    if (note) deliveries.push(note)
  }
  const labels = deliveries.map((d) => d.label)
  const preview =
    result.plan && canAdvise && !advice
      ? practicePreview(work.report, turn.text, result.plan, work.memberId)
      : undefined
  if (preview?.trial) outcome.practiceTrial = preview.trial
  const hint = result.plan ? preview?.hint : outcome.evidence === "reply" && !result.calls.length ? advice : undefined
  if (hint) labels.push(hint)
  if (labels.length) outcome.experience = labels
  outcome.retrieval = recall.source
  if (recall.source !== "local") {
    outcome.candidates = recall.hits.length
    outcome.recallMs = elapsed
    outcome.matched = matched
    outcome.ranked = ranked
  }
  if (task) outcome.taskId = task.id
  if (!ordinary) delete outcome.learnable
  if (method) {
    // An explicit order from a member or an enabled memory wins. The
    // reviewer never touches attachments, tool output or user-written steps.
    if (outcome.learnable && !memory && !turn.skills.length) {
      const review = reviewDraft(verified.text, leadOf(method))
      if (review) {
        verified.text = review.text
        outcome.draftReview = review.status
      }
    }
    outcome.skill = method.topic
    outcome.skillId = method.id
    outcome.skillVersion = method.version
  }
  return { ...result, ...verified, deliveries }
}
