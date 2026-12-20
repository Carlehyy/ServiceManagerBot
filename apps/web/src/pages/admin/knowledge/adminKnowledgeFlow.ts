import type {
  CreateSharedLibraryInput,
  KnowledgeAccess,
  KnowledgeFailure,
  KnowledgeGrant,
  KnowledgeMember,
  SaveLibraryGrantsInput,
  SharedLibrary,
} from './adminKnowledgeApi'

/**
 * 共享知识库管理页的全部状态流转（纯函数，不依赖 React）。
 * 页面组件只做三件事：按 load.seq 发请求、把结果转成事件、把状态渲染出来。
 *
 * 三条硬规则都落在这里：
 * 1. 授权弹窗的数据永远来自“打开时或冲突后重新拉取”的那一份列表，保存时带那份列表的 revision。
 * 2. 保存遇到 revision_conflict：丢掉过期草稿、重新读取并提示，不拿旧版本号重试，也不覆盖别人的新授权。
 * 3. 新建遇到 library_pending（或没拿到明确结果）：锁住表单，只能关闭，不让重复提交。
 */

export const LIBRARY_NAME_MAX = 80
export const LIBRARY_DESCRIPTION_MAX = 240
export const MAX_GRANTS = 200
export const DEFAULT_ACCESS: KnowledgeAccess = 'read'

export const ACCESS_LABELS: Record<KnowledgeAccess, string> = { read: '可读', manage: '可管理' }

/** 各操作的中文兜底文案：断网与服务端 5xx 不展示英文原文。 */
export const KNOWLEDGE_FALLBACKS = {
  list: '共享库列表加载失败，请稍后重试',
  create: '新建共享库失败，请稍后重试',
  grants: '授权保存失败，请稍后重试',
} as const

export type LibraryLock = 'pending' | 'unrecognized'

/** 这个共享库现在能不能改授权。不能时返回原因：还在等上游确认，或授权数据识别不了。 */
export function libraryLock(library: Pick<SharedLibrary, 'state' | 'grantIssue' | 'revision' | 'grantCount'>): LibraryLock | null {
  if (library.state !== 'ready') return 'pending'
  if (library.grantIssue || library.revision === null || library.grantCount === null) return 'unrecognized'
  return null
}

export function libraryLockText(lock: LibraryLock): string {
  return lock === 'pending'
    ? '共享库创建后还没有得到上游确认，核对之后才能修改授权。'
    : '这个共享库的授权数据无法识别，暂时不能修改，请联系维护人员。'
}

/** 列表行里紧跟在禁用按钮后面的短说明。 */
export function libraryLockHint(lock: LibraryLock): string {
  return lock === 'pending' ? '待核对后可授权' : '暂不能修改授权'
}

export function libraryBadge(library: Pick<SharedLibrary, 'state' | 'grantIssue' | 'revision' | 'grantCount'>): {
  variant: 'outline' | 'warning-light' | 'destructive-light'
  label: string
} {
  const lock = libraryLock(library)
  if (lock === 'pending') return { variant: 'warning-light', label: '待核对' }
  if (lock === 'unrecognized') return { variant: 'destructive-light', label: '数据异常' }
  return { variant: 'outline', label: '已就绪' }
}

/** 界面上指代一个成员：有姓名时「姓名（工号）」，否则只用工号。 */
export function memberLabel(member: Pick<KnowledgeMember, 'username' | 'name'>): string {
  const name = member.name?.trim()
  return name ? `${name}（${member.username}）` : member.username
}

/** 授权行上的名称。已不在可授权名单里的成员（已授权的账号后来不再符合条件）仍然显示出来，方便核对与移除。 */
export function grantRowLabel(userId: number, members: readonly KnowledgeMember[]): string {
  const member = members.find(item => item.id === userId)
  return member ? memberLabel(member) : `已不在可授权名单（ID ${userId}）`
}

const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' })
const sortText = (member: KnowledgeMember) => `${member.name?.trim() || member.username} ${member.username}`
const compareMembers = (a: KnowledgeMember, b: KnowledgeMember) => collator.compare(sortText(a), sortText(b)) || a.id - b.id

function sortGrants(rows: readonly KnowledgeGrant[], members: readonly KnowledgeMember[]): KnowledgeGrant[] {
  return [...rows].sort((a, b) =>
    collator.compare(grantRowLabel(a.userId, members), grantRowLabel(b.userId, members)) || a.userId - b.userId)
}

export type GrantChange =
  | { kind: 'add'; userId: number }
  | { kind: 'access'; userId: number; access: KnowledgeAccess }
  | { kind: 'remove'; userId: number }
  | { kind: 'clear' }

/**
 * 改一份授权草稿。只能添加名单里的成员，同一个人不重复，满了 200 就不再加；
 * 新加入的成员默认「可读」。
 */
export function applyGrantChange(rows: readonly KnowledgeGrant[], change: GrantChange, members: readonly KnowledgeMember[]): KnowledgeGrant[] {
  switch (change.kind) {
    case 'add':
      if (rows.length >= MAX_GRANTS || rows.some(row => row.userId === change.userId) || !members.some(member => member.id === change.userId)) {
        return [...rows]
      }
      return sortGrants([...rows, { userId: change.userId, access: DEFAULT_ACCESS }], members)
    case 'access':
      if (change.access !== 'read' && change.access !== 'manage') return [...rows]
      return rows.map(row => row.userId === change.userId ? { userId: row.userId, access: change.access } : row)
    case 'remove':
      return rows.filter(row => row.userId !== change.userId)
    case 'clear':
      return []
  }
}

/** 还可以添加的成员：名单里去掉已经授权的，按名称排序；授权满 200 以后不再提供。 */
export function grantCandidates(members: readonly KnowledgeMember[], rows: readonly KnowledgeGrant[]): KnowledgeMember[] {
  if (rows.length >= MAX_GRANTS) return []
  const granted = new Set(rows.map(row => row.userId))
  return members.filter(member => !granted.has(member.id)).sort(compareMembers)
}

/** 请求体里的授权：只带成员 ID 与权限级别。 */
export function grantsPayload(rows: readonly KnowledgeGrant[]): KnowledgeGrant[] {
  return rows.map(({ userId, access }) => ({ userId, access }))
}

/**
 * 已不在可授权名单里的授权行：成员停用或不再是普通成员后，已有的授权还在，但服务端不接受带着它们保存。
 * 这些行照常显示出来，保存之前要先移除。
 */
export function ineligibleGrants(rows: readonly KnowledgeGrant[], members: readonly KnowledgeMember[]): KnowledgeGrant[] {
  return rows.filter(row => !members.some(member => member.id === row.userId))
}

/** 与服务端同一口径：名称与描述是一段文字，不能有换行、制表符等控制字符。 */
const CONTROL_TEXT = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u

export interface LibraryFieldErrors {
  name?: string
  description?: string
  grants?: string
}

/** 与后端同一口径：按 Unicode 码点计长，首尾空白不计。 */
export const textLength = (text: string): number => Array.from(text).length

export function validateLibraryFields(fields: { name: string; description: string }): LibraryFieldErrors {
  const errors: LibraryFieldErrors = {}
  const name = fields.name.trim()
  if (!name) errors.name = '请输入名称'
  else if (CONTROL_TEXT.test(name)) errors.name = '名称里不能有换行或控制字符'
  else if (textLength(name) > LIBRARY_NAME_MAX) errors.name = `名称最多 ${LIBRARY_NAME_MAX} 个字`
  const description = fields.description.trim()
  if (CONTROL_TEXT.test(description)) errors.description = '描述里不能有换行或控制字符'
  else if (textLength(description) > LIBRARY_DESCRIPTION_MAX) errors.description = `描述最多 ${LIBRARY_DESCRIPTION_MAX} 个字`
  return errors
}

export interface CreateSession {
  open: boolean
  name: string
  description: string
  /** 新建时顺带授权的成员；默认为空（不授权任何成员）。 */
  rows: KnowledgeGrant[]
  errors: LibraryFieldErrors
  busy: boolean
  /**
   * 提交被拦下后的锁定：pending 是 library_pending，uncertain 是没拿到明确的结果（断网、超时、5xx）。
   * 锁定后不能再提交，只能关闭；重新打开是一份新的空表单。
   */
  lock: null | 'pending' | 'uncertain'
  failure: KnowledgeFailure | null
}

export const CREATE_LOCK_NOTES = {
  pending: {
    title: '暂不能新建共享库',
    description: '有同名的共享库还在等待上游确认创建结果。为避免重复创建，这次不再提交；请联系维护人员核对后再试。',
  },
  uncertain: {
    title: '创建结果未确认',
    description: '没有收到服务端的创建结果。为避免重复创建，这次不再提交；请关闭窗口并刷新列表，确认共享库是否已创建。',
  },
} as const

type GrantsCommon = { libraryId: string; libraryName: string }

/** 重新读取的原因：open 是打开弹窗或主动重新加载；conflict / pending 是保存被拒，读完后要提示一次。 */
type GrantsReason = 'open' | 'conflict' | 'pending'

/** 正在重新读取列表：seq 是它等待的那一次请求，只有这一次的结果才会进入编辑。 */
export interface GrantsLoading extends GrantsCommon {
  phase: 'loading'
  reason: GrantsReason
  seq: number
}

export interface GrantsFailed extends GrantsCommon {
  phase: 'failed'
  message: string
  /** 共享库已不在列表里时不再提供重试。 */
  retryable: boolean
  /** 重试成功后仍然要提示上一次保存被拒的原因。 */
  reason: GrantsReason
}

export interface GrantsEditing extends GrantsCommon {
  phase: 'editing'
  /** 不是 null 时只能查看：原因见 libraryLockText。 */
  lock: LibraryLock | null
  /** 编辑所基于的版本号，保存时带上；锁定的库为 null。 */
  revision: number | null
  rows: KnowledgeGrant[]
  /** 上一次保存被拒的原因，重新读取后提示一次。 */
  notice: 'conflict' | 'pending' | null
  busy: boolean
  failure: KnowledgeFailure | null
}

export type GrantsSession = GrantsLoading | GrantsFailed | GrantsEditing

export const GRANTS_NOTICES = {
  conflict: {
    title: '授权已被修改，这次没有保存',
    description: '其他人在你编辑期间改过这个共享库的授权。已载入最新授权，你的改动没有保存，请核对后重新调整再保存。',
  },
  pending: {
    title: '共享库待核对，这次没有保存',
    description: '这个共享库还在等待上游确认，暂时不能修改授权。已载入最新授权；长时间没有就绪请联系维护人员。',
  },
} as const

export interface AdminKnowledgeState {
  /** 列表请求：seq 每请求一次加一，只认最新一次的结果。 */
  load: { seq: number; status: 'idle' | 'pending' }
  list: {
    loaded: boolean
    libraries: SharedLibrary[]
    members: KnowledgeMember[]
    hidden: number
    /** 最近一次刷新失败的原因；已有数据时显示为“刷新失败”提示，数据保留。 */
    error: string | null
  }
  create: CreateSession
  grants: GrantsSession | null
}

export type AdminKnowledgeEvent =
  | { type: 'load-succeeded'; seq: number; libraries: SharedLibrary[]; members: KnowledgeMember[]; hidden: number }
  | { type: 'load-failed'; seq: number; message: string }
  | { type: 'refresh' }
  | { type: 'open-create' }
  | { type: 'close-create' }
  | { type: 'create-field'; field: 'name' | 'description'; value: string }
  | { type: 'create-errors'; errors: LibraryFieldErrors }
  | { type: 'create-grants'; change: GrantChange }
  | { type: 'create-started' }
  | { type: 'create-succeeded' }
  | { type: 'create-failed'; failure: KnowledgeFailure }
  | { type: 'open-grants'; libraryId: string }
  | { type: 'close-grants' }
  | { type: 'reload-grants' }
  | { type: 'grants-change'; change: GrantChange }
  | { type: 'grants-started' }
  | { type: 'grants-succeeded' }
  | { type: 'grants-failed'; failure: KnowledgeFailure }

const closedCreate = (): CreateSession => ({
  open: false, name: '', description: '', rows: [], errors: {}, busy: false, lock: null, failure: null,
})

const openCreate = (): CreateSession => ({ ...closedCreate(), open: true })

export function initialAdminKnowledgeState(): AdminKnowledgeState {
  return {
    load: { seq: 1, status: 'pending' },
    list: { loaded: false, libraries: [], members: [], hidden: 0, error: null },
    create: closedCreate(),
    grants: null,
  }
}

/** 请求一次列表：seq 加一并标记进行中，组件据此发请求。 */
function requestLoad(state: AdminKnowledgeState): AdminKnowledgeState {
  return { ...state, load: { seq: state.load.seq + 1, status: 'pending' } }
}

const findLibrary = (libraries: readonly SharedLibrary[], id: string) => libraries.find(item => item.id === id)

/** 编辑中来了新的列表数据时只同步“能不能改”：草稿与版本号不动，留给保存时的冲突检查。 */
function syncGrantsLock(session: GrantsEditing, libraries: readonly SharedLibrary[]): GrantsSession {
  const fresh = findLibrary(libraries, session.libraryId)
  if (!fresh) return session
  const lock = libraryLock(fresh)
  return lock === session.lock ? session : { ...session, lock }
}

/** 弹窗等待的那次请求成功了：用这一份最新数据开始编辑。 */
function settleGrants(session: GrantsLoading, list: Pick<AdminKnowledgeState['list'], 'libraries' | 'members'>): GrantsSession {
  const library = findLibrary(list.libraries, session.libraryId)
  if (!library) {
    return {
      libraryId: session.libraryId, libraryName: session.libraryName, phase: 'failed', retryable: false, reason: session.reason,
      message: '这个共享库已不在列表里，可能已被删除。关闭窗口并刷新页面后确认。',
    }
  }
  const lock = libraryLock(library)
  return {
    libraryId: library.id,
    libraryName: library.name,
    phase: 'editing',
    lock,
    revision: lock ? null : library.revision,
    // 数据异常时只读地列出能识别的那部分授权，方便核对与反馈；完整的条数以列表里的计数为准。
    rows: sortGrants(library.grants, list.members),
    notice: session.reason === 'open' ? null : session.reason,
    busy: false,
    failure: null,
  }
}

export function adminKnowledgeReducer(state: AdminKnowledgeState, event: AdminKnowledgeEvent): AdminKnowledgeState {
  switch (event.type) {
    case 'load-succeeded': {
      // 过期或重复的响应直接丢弃：期间已经又请求过一次，或者这一次已经有了结果。
      if (event.seq !== state.load.seq || state.load.status !== 'pending') return state
      const list = { loaded: true, libraries: event.libraries, members: event.members, hidden: event.hidden, error: null }
      const grants = state.grants
      return {
        ...state,
        load: { seq: state.load.seq, status: 'idle' },
        list,
        grants: grants?.phase === 'loading' && grants.seq === event.seq
          ? settleGrants(grants, list)
          : grants?.phase === 'editing' ? syncGrantsLock(grants, list.libraries) : grants,
      }
    }
    case 'load-failed': {
      if (event.seq !== state.load.seq || state.load.status !== 'pending') return state
      const grants = state.grants
      return {
        ...state,
        load: { seq: state.load.seq, status: 'idle' },
        list: { ...state.list, error: event.message },
        // 等待数据的弹窗按失败处理：读不到最新授权就不允许编辑与保存。
        grants: grants?.phase === 'loading' && grants.seq === event.seq
          ? {
            libraryId: grants.libraryId, libraryName: grants.libraryName, phase: 'failed',
            message: event.message, retryable: true, reason: grants.reason,
          }
          : grants,
      }
    }
    case 'refresh':
      return requestLoad(state)
    case 'open-create':
      // 成员名单来自列表：列表读出来之前不打开，免得把“没读到成员”显示成“没有可授权的成员”。
      if (!state.list.loaded || state.grants || state.create.busy) return state
      return { ...state, create: openCreate() }
    case 'close-create':
      if (state.create.busy) return state
      return { ...state, create: closedCreate() }
    case 'create-field': {
      const create = state.create
      if (!create.open || create.busy || create.lock) return state
      // 改动过的字段不再报错，重新提交时再整体校验。
      const next: CreateSession = event.field === 'name'
        ? { ...create, name: event.value, errors: { ...create.errors, name: undefined } }
        : { ...create, description: event.value, errors: { ...create.errors, description: undefined } }
      return { ...state, create: next }
    }
    case 'create-errors':
      return state.create.open ? { ...state, create: { ...state.create, errors: event.errors } } : state
    case 'create-grants': {
      const create = state.create
      if (!create.open || create.busy || create.lock) return state
      return { ...state, create: { ...create, rows: applyGrantChange(create.rows, event.change, state.list.members) } }
    }
    case 'create-started':
      return state.create.open && !state.create.busy && !state.create.lock
        ? { ...state, create: { ...state.create, busy: true, failure: null } }
        : state
    case 'create-succeeded':
      // 保存后重新读取：新共享库（可能还在等待上游确认）与最新版本号都来自列表。
      return requestLoad({ ...state, create: closedCreate() })
    case 'create-failed': {
      const create = state.create
      if (!create.open || !create.busy) return state
      const failure = event.failure
      const lock: CreateSession['lock'] = failure.kind === 'pending'
        ? 'pending'
        : failure.kind === 'error' && failure.uncertain ? 'uncertain' : null
      const next = { ...state, create: { ...create, busy: false, failure, lock } }
      // 结果不明时同步刷新列表：待核对的库要尽快出现，管理员才能据此判断。
      return lock ? requestLoad(next) : next
    }
    case 'open-grants': {
      if (state.grants || state.create.open) return state
      const library = findLibrary(state.list.libraries, event.libraryId)
      // 只能打开现在可以改授权的库；读的还是最新的数据，打开后再读一次。
      if (!library || libraryLock(library)) return state
      const grants: GrantsLoading = { libraryId: library.id, libraryName: library.name, phase: 'loading', reason: 'open', seq: state.load.seq + 1 }
      return requestLoad({ ...state, grants })
    }
    case 'close-grants':
      if (state.grants?.phase === 'editing' && state.grants.busy) return state
      return { ...state, grants: null }
    case 'reload-grants': {
      const session = state.grants
      if (!session || session.phase === 'loading' || (session.phase === 'editing' && session.busy) || (session.phase === 'failed' && !session.retryable)) {
        return state
      }
      // 读取失败后的重试保留原来的原因，读成之后仍要提示上一次保存被拒。
      const reason = session.phase === 'failed' ? session.reason : 'open'
      const grants: GrantsLoading = { libraryId: session.libraryId, libraryName: session.libraryName, phase: 'loading', reason, seq: state.load.seq + 1 }
      return requestLoad({ ...state, grants })
    }
    case 'grants-change': {
      const session = state.grants
      if (session?.phase !== 'editing' || session.lock || session.busy) return state
      return { ...state, grants: { ...session, rows: applyGrantChange(session.rows, event.change, state.list.members), notice: null } }
    }
    case 'grants-started': {
      const session = state.grants
      if (session?.phase !== 'editing' || session.lock || session.busy || session.revision === null) return state
      return { ...state, grants: { ...session, busy: true, failure: null } }
    }
    case 'grants-succeeded':
      return requestLoad({ ...state, grants: null })
    case 'grants-failed': {
      const session = state.grants
      if (session?.phase !== 'editing' || !session.busy) return state
      const failure = event.failure
      if (failure.kind === 'conflict' || failure.kind === 'pending') {
        // 版本已过期或库又在等待确认：丢掉这份草稿，重新读取后让管理员看着最新授权再决定。
        const grants: GrantsLoading = {
          libraryId: session.libraryId, libraryName: session.libraryName, phase: 'loading', reason: failure.kind, seq: state.load.seq + 1,
        }
        return requestLoad({ ...state, grants })
      }
      return { ...state, grants: { ...session, busy: false, failure } }
    }
  }
}

/** 现在能不能提交新建。 */
export function canSubmitCreate(create: CreateSession): boolean {
  return create.open && !create.busy && create.lock === null
}

export type CreateSubmitPlan =
  | { kind: 'blocked' }
  | { kind: 'invalid'; errors: LibraryFieldErrors }
  | { kind: 'submit'; payload: CreateSharedLibraryInput }

/** 提交新建前先在本地校验：字段不合法、或带着已不在名单里的成员时，不发请求。 */
export function createSubmitPlan(create: CreateSession, members: readonly KnowledgeMember[]): CreateSubmitPlan {
  if (!canSubmitCreate(create)) return { kind: 'blocked' }
  const errors = validateLibraryFields({ name: create.name, description: create.description })
  const ineligible = ineligibleGrants(create.rows, members).length
  if (ineligible > 0) errors.grants = `有 ${ineligible} 名成员已不在可授权名单，请先移除再提交`
  return Object.keys(errors).length > 0 ? { kind: 'invalid', errors } : {
    kind: 'submit',
    payload: { name: create.name.trim(), description: create.description.trim(), grants: grantsPayload(create.rows) },
  }
}

/**
 * 现在能不能保存授权：在编辑、未锁定、不在保存中，并且每一行都还是可授权的成员。
 * 名单外的成员要先把那一行移除，否则服务端不接受。
 */
export function canSaveGrants(session: GrantsSession | null, members: readonly KnowledgeMember[]): session is GrantsEditing {
  return session?.phase === 'editing' && session.lock === null && !session.busy && session.revision !== null
    && ineligibleGrants(session.rows, members).length === 0
}

/** 保存授权的请求体：版本号来自弹窗所基于的那份列表。不能保存时为 null。 */
export function grantsSaveInput(session: GrantsSession | null, members: readonly KnowledgeMember[]): SaveLibraryGrantsInput | null {
  if (!canSaveGrants(session, members) || session.revision === null) return null
  return { revision: session.revision, grants: grantsPayload(session.rows) }
}

/** 读屏播报：加载与刷新进行中才说话，失败由提示条自己播报。 */
export function listAnnouncement(state: AdminKnowledgeState): string {
  if (state.load.status !== 'pending') return ''
  return state.list.loaded ? '正在刷新共享库列表' : '正在加载共享库列表'
}
