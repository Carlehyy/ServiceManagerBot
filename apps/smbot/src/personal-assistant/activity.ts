import path from "node:path"
import { z } from "zod"
import { ModelStorage } from "../model-config/storage.js"

const series = z.strictObject({ today: z.iso.date(), counts: z.array(z.int().nonnegative()).length(28) })
const day = 86_400_000

// A rolling calendar in Beijing time, independent of the container's timezone.
export function calendar(raw: unknown, now: number) {
  const today = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10)
  const saved = series.optional().parse(raw)
  const shift = saved ? (Date.parse(today) - Date.parse(saved.today)) / day : 28
  if (shift < 0) throw Error("activity_clock_behind")
  const counts = Array.from({ length: 28 }, (_, i) => saved?.counts[i + shift] ?? 0)
  return { today, counts }
}

// Optional sidecar. An unreadable count must never overwrite a member's data,
// block their workspace or turn a committed reply into a retry.
export class AssistantActivity {
  private readonly store: ModelStorage
  constructor(directory: string) {
    this.store = new ModelStorage(path.join(directory, "activity"))
  }

  read(id: number) {
    try {
      return calendar(this.store.read(id), Date.now())
    } catch {
      return null
    }
  }

  record(id: number) {
    const activity = this.read(id)
    if (!activity) return
    activity.counts[27] = activity.counts[27]! + 1
    try {
      this.store.write(id, activity)
    } catch {
      // The answer was already saved. Do not resubmit it on a statistics error.
    }
  }
}
