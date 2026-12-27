import type { Projects } from "../admin/projects.js"
import { projectDay } from "../admin/project-contract.js"
import { practiceReport, type PracticeReport, type PracticeStore } from "./practices.js"

type Source = Pick<Projects, "practiceVersion" | "practiceWorkspace">
type Entry = { owner: string; doc: PracticeStore; version: string; report: PracticeReport }

// Keep only bounded receipt metadata. Project changes (including writes from
// another SQLite connection) and local midnight invalidate the projection.
// Never rewrite a workspace revision while a member is editing or chatting.
export class PracticeReview {
  private entries = new Map<number, Entry>()
  private timer = setInterval(() => this.tick(), 5000).unref()

  constructor(
    private source: (id: number) => Source,
    private identity: (id: number) => string | undefined,
  ) {}

  get(id: number, owner: string, doc: PracticeStore) {
    const previous = this.entries.get(id)
    this.entries.delete(id)
    if (doc.reflectionOff || !doc.practices?.some((g) => !g.paused)) return practiceReport(doc)
    try {
      const source = this.source(id)
      const version = projectDay() + "/" + source.practiceVersion()
      const data = { practices: doc.practices }
      if (
        previous?.owner === owner &&
        previous.version === version &&
        JSON.stringify(previous.doc) === JSON.stringify(data)
      ) {
        this.entries.set(id, previous)
        return previous.report
      }
      const ids = doc.practices.flatMap((g) => (g.paused ? [] : g.samples.map((s) => s.project)))
      const workspace = source.practiceWorkspace(ids)
      const report = practiceReport(data, () => workspace)
      if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!)
      this.entries.set(id, { owner, doc: structuredClone(data), version, report })
      return report
    } catch {
      return practiceReport(doc)
    }
  }

  private tick() {
    const next = this.entries.entries().next().value
    if (!next) return
    const [id, entry] = next
    try {
      if (this.identity(id) === entry.owner) {
        this.get(id, entry.owner, entry.doc)
        return
      }
    } catch {
      /* remove inactive or unverifiable identities */
    }
    this.entries.delete(id)
  }

  close() {
    clearInterval(this.timer)
    this.entries.clear()
  }
}
