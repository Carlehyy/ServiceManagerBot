import type { ExcalidrawElement } from '@excalidraw/excalidraw/element/types'
import type { PostDoc } from '../community/best-practices/postDoc'
import type { TemplateId } from './templates'
import { ApiError } from '@/lib/api'

export type Content = PostDoc | readonly ExcalidrawElement[]
export type Note = {
  id: string
  archived?: boolean
  revision: number
  template: TemplateId
  title: string
  content: Content
}
export type Saved = Pick<Note, 'id' | 'revision' | 'title'>
export type Status = 'clean' | 'dirty' | 'saving' | 'saved' | 'error' | 'conflict'

/** 保存请求始终串行。进行中若继续输入，只补发最新快照。 */
export class NoteSave {
  private running?: Promise<boolean>
  private timer?: ReturnType<typeof setTimeout>
  private changed = false
  status: Status = 'clean'
  constructor(
    public note: Note,
    private write: (note: Note) => Promise<Saved>,
    private notify: (message?: string) => void,
  ) {}
  get dirty() {
    return this.changed || !!this.running
  }
  edit(patch: Partial<Pick<Note, 'content' | 'title'>>) {
    this.note = { ...this.note, ...patch }
    this.changed = true
    if (this.status === 'conflict') return
    this.status = 'dirty'
    this.notify()
    clearTimeout(this.timer)
    this.timer = setTimeout(() => void this.flush(), 650)
  }
  discard() {
    clearTimeout(this.timer)
    this.changed = false
  }
  copy(id: string) {
    this.note = { ...this.note, revision: 0, id, title: this.note.title.slice(0, 115) + ' 副本' }
    this.status = 'dirty'
    this.changed = true
    return this.flush()
  }
  flush(): Promise<boolean> {
    clearTimeout(this.timer)
    if (this.status === 'conflict') return Promise.resolve(false)
    if (this.running) return this.running
    if (!this.changed) return Promise.resolve(true)
    this.running = this.send().finally(() => {
      this.running = undefined
    })
    return this.running
  }
  private async send() {
    this.status = 'saving'
    this.notify()
    try {
      while (this.changed) {
        const current = this.note
        const result = await this.write(current)
        this.changed = this.note !== current
        this.note = { ...this.note, revision: result.revision, title: this.changed ? this.note.title : result.title }
      }
      this.status = 'saved'
      this.notify()
      return true
    } catch (e) {
      clearTimeout(this.timer)
      this.status = e instanceof ApiError && (e.status === 409 || e.status === 404) ? 'conflict' : 'error'
      this.notify(
        e instanceof ApiError
          ? e.status === 413
            ? '内容超过 4 MB，请精简后再试'
            : e.message
          : '保存失败，请检查连接后重试',
      )
      return false
    }
  }
}
