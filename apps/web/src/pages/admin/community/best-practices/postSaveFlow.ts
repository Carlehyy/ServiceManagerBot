/**
 * 帖子的保存流程：自动保存、离开页面时的补存、发布前先保存，都走这里。
 *
 * - 同一时刻只有一个保存在进行：进行中又要求保存时登记一次重跑，等这一次结束后把最新的内容再存一遍。
 * - 新帖子等有了标题或内容才建草稿，建好后把地址换成编辑地址。
 * - 版本冲突（409）与帖子被删（404）时停下，交给界面处理；其它失败也停下，等下一次改动或手动重试，
 *   不自动反复重试。
 * - 不依赖 React：界面把「读最新内容」和「保存后的回调」接进来，组件卸载后流程仍能把最后一段内容存完。
 */
import { postDocHasContent, postDocHasPendingUploads, type PostDoc } from './postDoc'
import { isPostNotFound, isRevisionConflict, postErrorMessage } from './postFormat'
import type { PostExtras, PostDetailView } from './postsApi'

export type SaveOutcome = 'none' | 'saved' | 'error' | 'conflict' | 'deleted'

export type SaveResult =
  | { kind: 'saving' }
  | { kind: 'saved'; detail: PostDetailView; savedAt: Date }
  | { kind: 'conflict' }
  | { kind: 'deleted' }
  | { kind: 'error'; message: string }

/** 内容的指纹：标题去掉首尾空白后与正文一起比较，判断有没有没保存的修改。 */
export const contentKey = (title: string, doc: PostDoc, extras?: PostExtras) => JSON.stringify([title.trim(), doc, extras])

export interface PostSaveFlowDeps {
  /** 当前（最新）的标题与正文。 */
  read: () => { extras?: PostExtras; title: string; doc: PostDoc }
  create: (input: { extras?: PostExtras; title: string; doc: PostDoc }) => Promise<PostDetailView>
  save: (id: string, input: { extras?: PostExtras; title: string; doc: PostDoc; revision: number }) => Promise<PostDetailView>
  onResult: (result: SaveResult) => void
  /** 新帖子第一次保存成功后：记下帖子 ID，并把地址换成编辑地址。 */
  onCreated: (id: string) => void
}

export class PostSaveFlow {
  private savedKey: string
  private id: string | null
  private revision: number
  private running = false
  private rerun = false
  private promise: Promise<void> = Promise.resolve()
  private closed = false
  private outcome: SaveOutcome = 'none'

  constructor(
    private readonly deps: PostSaveFlowDeps,
    init: { id: string | null; key: string; revision: number },
  ) {
    this.id = init.id
    this.savedKey = init.key
    this.revision = init.revision
  }

  get busy(): boolean {
    return this.running
  }
  get lastOutcome(): SaveOutcome {
    return this.outcome
  }
  get postId(): string | null {
    return this.id
  }
  /** 下一次保存、发布、下线要带的版本号。 */
  get currentRevision(): number {
    return this.revision
  }

  /** 当前内容与最后一次保存的不一致。 */
  dirty(): boolean {
    const current = this.deps.read()
    return contentKey(current.title, current.doc, current.extras) !== this.savedKey
  }

  /** 作者放弃这个页面里的修改、按服务端那一份继续（版本冲突后重新加载，或打开帖子时）。 */
  reset(next: { key: string; revision: number }): void {
    this.savedKey = next.key
    this.revision = next.revision
    this.outcome = 'saved'
  }

  /** 发布、下线之后版本号会变：记下新的版本号，内容不变。 */
  adopt(detail: Pick<PostDetailView, 'revision'>): void {
    this.revision = detail.revision
  }

  /** 帖子已被删除：此后不再保存。 */
  close(): void {
    this.closed = true
  }

  /** 保存到没有可保存的内容为止。已有保存在进行时，登记一次重跑并返回同一个 promise。 */
  run(): Promise<void> {
    if (this.running) {
      this.rerun = true
      return this.promise
    }
    this.promise = this.loop()
    return this.promise
  }

  private async loop(): Promise<void> {
    this.running = true
    try {
      do {
        this.rerun = false
        if (this.closed) return
        if (!(await this.step())) return
      } while (this.rerun)
    } finally {
      this.running = false
    }
  }

  /** 存一次最新的内容。返回流程是否还能继续（需要人处理的情况返回 false）。 */
  private async step(): Promise<boolean> {
    // 冲突之后不再自动尝试（离开页面时的补存也会走到这里），直到作者重新加载（reset）。
    if (this.outcome === 'conflict') return false
    const snapshot = this.deps.read()
    const key = contentKey(snapshot.title, snapshot.doc, snapshot.extras)
    // 与最后一次保存的相同：没东西可存。
    if (key === this.savedKey) return true
    const payload = { ...(snapshot.extras ? { extras: snapshot.extras } : {}), title: snapshot.title.trim(), doc: snapshot.doc }
    // 新帖子等有了标题或内容再建草稿，不留下空帖子。
    if (
      this.id === null &&
      payload.title === '' &&
      !postDocHasContent(payload.doc) &&
      !payload.extras?.summary.trim() &&
      payload.extras?.cover == null &&
      !payload.extras?.attachments.length
    )
      return true
    this.deps.onResult({ kind: 'saving' })
    try {
      const detail =
        this.id === null ? await this.deps.create(payload) : await this.deps.save(this.id, { ...payload, revision: this.revision })
      this.savedKey = key
      this.revision = detail.revision
      if (this.id === null) {
        this.id = detail.id
        this.deps.onCreated(detail.id)
      }
      this.outcome = 'saved'
      this.deps.onResult({ kind: 'saved', detail, savedAt: new Date() })
      return true
    } catch (reason) {
      if (isRevisionConflict(reason)) {
        // 别处已经改过：不覆盖，停在这里等作者决定。
        this.outcome = 'conflict'
        this.deps.onResult({ kind: 'conflict' })
        return false
      }
      if (isPostNotFound(reason)) {
        // 帖子在别处被删了：再存也没有地方放。
        this.outcome = 'deleted'
        this.closed = true
        this.deps.onResult({ kind: 'deleted' })
        return false
      }
      this.outcome = 'error'
      this.deps.onResult({ kind: 'error', message: postErrorMessage(reason, '保存没有成功，请检查网络后重试') })
      return false
    }
  }
}

/** 发布前在本地先查一遍，说清楚差什么；可以发布时返回 null。与服务端的判定同一口径（服务端仍会再查一次）。 */
export function postPublishProblem(title: string, doc: PostDoc): 'title' | 'empty' | 'uploading' | null {
  if (title.trim() === '') return 'title'
  if (!postDocHasContent(doc)) return 'empty'
  if (postDocHasPendingUploads(doc)) return 'uploading'
  return null
}
