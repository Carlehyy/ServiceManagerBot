/**
 * 成员知识库的纯逻辑：输入校验、状态与文案映射、错误文案、请求代次。
 * 不依赖 React、DOM 与时钟，页面与测试共用同一套规则。
 */
import {
  KnowledgeApiError,
  type KnowledgeDocument,
  type KnowledgeLibrary,
  type KnowledgeLibraryKind,
  type KnowledgeLibrariesResult,
  type PrivateLibraryState,
} from './memberApi'

export const PASSPHRASE_MIN = 12
export const PASSPHRASE_MAX = 128
export const KNOWLEDGE_FILE_MAX_BYTES = 10 * 1024 * 1024
export const KNOWLEDGE_FILE_EXTENSIONS = ['pdf', 'docx', 'txt', 'md'] as const
export const KNOWLEDGE_FILE_ACCEPT = KNOWLEDGE_FILE_EXTENSIONS.map(extension => `.${extension}`).join(',')
export const KNOWLEDGE_FILE_TYPE_LABEL = 'PDF、DOCX、TXT、MD'
export const KNOWLEDGE_FILE_MAX_LABEL = '10 MB'
export const KNOWLEDGE_DOCUMENT_LIMIT = 50
/** 文件名（含扩展名）的长度范围，与服务端一致。 */
export const KNOWLEDGE_FILE_NAME_MIN = 5
export const KNOWLEDGE_FILE_NAME_MAX = 180
/** Windows 与服务端都不接受的文件名字符，外加零宽格式字符。 */
const FILE_NAME_FORBIDDEN = /[<>:"/\\|?*\p{Cf}]/u
/** 检索词的输入上限：输入框按它限长，提交前再按码点核对一次。 */
export const KNOWLEDGE_SEARCH_MAX = 200
/** 解锁的有效时长，只用于文案；真正的到期时刻以服务端的 expiresAt 为准。 */
export const PRIVATE_UNLOCK_MINUTES = 30
export const DEFAULT_PRIVATE_LIBRARY_NAME = '我的知识库'
/** setTimeout 的最大延时，超过它定时器会被浏览器当成 1 毫秒立即触发。 */
export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1

/** 当前时刻（epoch 毫秒）。只在事件处理与副作用里调用，渲染期间不读时钟。 */
export const nowEpochMs = (): number => Date.now()

// ---------- 弹窗关闭后的焦点去处 ----------

/**
 * 弹窗入口的标记：宽屏表格与窄屏列表各有一个的按钮（设置口令、解锁、修改口令、某份资料的删除）都带上它，
 * 关闭弹窗时按值找到当前宽度下看得见的那个。值由下面两个函数给出，不直接拼属性选择器。
 */
export const KNOWLEDGE_ENTRY_ATTR = 'data-knowledge-entry'
export const libraryEntry = (action: 'open' | 'unlock' | 'change'): string => `library-${action}`
export const documentRemoveEntry = (documentId: string): string => `document-remove:${documentId}`

/**
 * 取指定入口里当前看得见的那个：两套布局同时在页面里、靠宽度显隐，打开弹窗后宽度可能已经变了，
 * 被点中的那个按钮还在页面里却接不住焦点。没有布局信息的环境（如静态渲染）里两个都「看不见」，取第一个。
 */
export function visibleEntry(root: ParentNode, entry: string): HTMLButtonElement | null {
  const matches = Array.from(root.querySelectorAll<HTMLButtonElement>(`[${KNOWLEDGE_ENTRY_ATTR}]`))
    .filter(node => node.dataset.knowledgeEntry === entry)
  return matches.find(node => node.getClientRects().length > 0) ?? matches[0] ?? null
}

/**
 * 弹窗关闭后接焦点的元素：成功后的指定去处优先；取消时交给看得见且没被禁用的入口；
 * 入口没有了（例如那一行换了状态）或删除已提交，就交给所在区域的标题。任何一种情况都不落回页面顶部。
 */
export function dialogFocusTarget(
  root: ParentNode, preferred: HTMLElement | null, entry: string | null, heading: HTMLElement | null,
): HTMLElement | null {
  if (preferred) return preferred
  const usable = entry ? visibleEntry(root, entry) : null
  return usable && !usable.disabled ? usable : heading
}

// ---------- 口令 ----------

/** 与服务端一致的控制字符范围：Cc、Cs、行分隔符与段分隔符。 */
const CONTROL_TEXT = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u

/**
 * 口令长度按 Unicode 码点计：一个汉字或一个表情都算一个字符。
 * 与服务端一致：不裁剪。首尾空白与控制字符直接判为不合格，而不是悄悄改掉再发出去（发出去也会被拒）。
 */
export function passphraseProblem(value: string): string {
  if (!value) return '请输入口令'
  if (value.trim() !== value) return '口令首尾不能有空格或换行'
  if (CONTROL_TEXT.test(value)) return '口令不能包含控制字符'
  const length = Array.from(value).length
  if (length < PASSPHRASE_MIN) return `口令至少 ${PASSPHRASE_MIN} 个字符`
  if (length > PASSPHRASE_MAX) return `口令不能超过 ${PASSPHRASE_MAX} 个字符`
  return ''
}

export type PassphraseField = 'current' | 'passphrase' | 'confirm'
export interface PassphraseProblem {
  field: PassphraseField
  message: string
}

/** 设置口令：设置一次并确认，提交后创建私人库并解锁。 */
export function passphraseSetupProblem(passphrase: string, confirm: string): PassphraseProblem | null {
  const problem = passphraseProblem(passphrase)
  if (problem) return { field: 'passphrase', message: problem }
  if (confirm !== passphrase) return { field: 'confirm', message: '两次输入的口令不一致' }
  return null
}

/** 修改：当前口令必填，新口令不能与当前口令相同，并确认一次。 */
export function passphraseChangeProblem(currentPassphrase: string, passphrase: string, confirm: string): PassphraseProblem | null {
  if (!currentPassphrase) return { field: 'current', message: '请输入当前口令' }
  const problem = passphraseProblem(passphrase)
  if (problem) return { field: 'passphrase', message: problem }
  if (passphrase === currentPassphrase) return { field: 'passphrase', message: '新口令不能与当前口令相同' }
  if (confirm !== passphrase) return { field: 'confirm', message: '两次输入的新口令不一致' }
  return null
}

// ---------- 上传文件 ----------

export function knowledgeFileExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase()
}

function fileNameProblem(name: string): string {
  const length = Array.from(name).length
  if (length < KNOWLEDGE_FILE_NAME_MIN || length > KNOWLEDGE_FILE_NAME_MAX) {
    return `文件名（含扩展名）需要 ${KNOWLEDGE_FILE_NAME_MIN} 到 ${KNOWLEDGE_FILE_NAME_MAX} 个字符`
  }
  if (name.trim() !== name || /^[. ]/.test(name)) return '文件名不能以点或空格开头，首尾也不能有空格'
  if (FILE_NAME_FORBIDDEN.test(name)) return '文件名不能包含 < > : " / \\ | ? * 这类符号'
  return ''
}

/** 上传前的本地校验，与服务端的规则保持一致，为了在打开上传之前就说清楚原因；返回空串表示可以上传。 */
export function knowledgeFileProblem(file: { name: string; size: number }, documentCount: number): string {
  if (documentCount >= KNOWLEDGE_DOCUMENT_LIMIT) {
    return `每个知识库最多 ${KNOWLEDGE_DOCUMENT_LIMIT} 份资料，请先删除不再使用的资料`
  }
  // 写成否定判断：size 缺失或不是数字时同样拒绝。
  if (!(file.size > 0)) return '不能上传空文件'
  if (file.size > KNOWLEDGE_FILE_MAX_BYTES) return `文件超过 ${KNOWLEDGE_FILE_MAX_LABEL} 上限，请压缩或拆分后再试`
  // 先看文件名规则，再看扩展名：'.隐藏.txt'、'名字.txt ' 这类问题要给出准确原因。
  const nameProblem = fileNameProblem(file.name)
  if (nameProblem) return nameProblem
  const extension = knowledgeFileExtension(file.name)
  if (!(KNOWLEDGE_FILE_EXTENSIONS as readonly string[]).includes(extension)) {
    return `仅支持 ${KNOWLEDGE_FILE_TYPE_LABEL} 格式`
  }
  return ''
}

export function formatBytes(size: number | undefined): string {
  if (size === undefined || !Number.isFinite(size) || size < 0) return '—'
  if (size < 1024) return `${size} B`
  const kilobytes = size / 1024
  const trimZero = (value: string) => value.replace(/\.0$/, '')
  if (kilobytes < 1024) return `${trimZero(kilobytes.toFixed(kilobytes < 10 ? 1 : 0))} KB`
  return `${trimZero((kilobytes / 1024).toFixed(1))} MB`
}

// ---------- 检索 ----------

export function searchQueryProblem(query: string): string {
  const value = query.trim()
  if (!value) return '请输入关键词'
  if (Array.from(value).length > KNOWLEDGE_SEARCH_MAX) return `关键词不能超过 ${KNOWLEDGE_SEARCH_MAX} 个字符`
  return ''
}

// ---------- 资料状态 ----------

export type StatusBadgeVariant = 'outline' | 'warning-light' | 'destructive-light'
export interface DocumentStatusView {
  label: string
  variant: StatusBadgeVariant
  /** 还在变化中（解析、删除）：列表需要继续刷新进度。 */
  settling: boolean
  downloadable: boolean
}

const UNKNOWN_STATUS: DocumentStatusView = { label: '状态未知', variant: 'warning-light', settling: true, downloadable: true }
const DOCUMENT_STATUS = new Map<string, DocumentStatusView>([
  ['pending', { label: '待解析', variant: 'warning-light', settling: true, downloadable: true }],
  ['processing', { label: '解析中', variant: 'outline', settling: true, downloadable: true }],
  ['finalizing', { label: '收尾中', variant: 'outline', settling: true, downloadable: true }],
  // 已完成是逐行重复的正常状态：中性徽章，颜色只留给待解析、失败、取消和未知。
  ['completed', { label: '已完成', variant: 'outline', settling: false, downloadable: true }],
  ['failed', { label: '解析失败', variant: 'destructive-light', settling: false, downloadable: true }],
  ['cancelled', { label: '已取消', variant: 'warning-light', settling: false, downloadable: true }],
  // 删除是异步的：删除中不再提供下载与删除。
  ['deleting', { label: '删除中', variant: 'outline', settling: true, downloadable: false }],
  ['unknown', UNKNOWN_STATUS],
])
/** 状态不认识（包括上游的新状态）一律按「状态未知」显示，不留空白也不报错。 */
export function documentStatusView(status: string): DocumentStatusView {
  return DOCUMENT_STATUS.get(status) ?? UNKNOWN_STATUS
}

export function hasSettlingDocuments(documents: readonly Pick<KnowledgeDocument, 'status'>[]): boolean {
  return documents.some(item => documentStatusView(item.status).settling)
}

/** 进度轮询用来判断「刷新了但没有变化」的指纹。 */
export function documentsSignature(documents: readonly Pick<KnowledgeDocument, 'id' | 'status'>[]): string {
  return documents.map(item => `${item.id}:${item.status}`).join('|')
}

// ---------- 知识库 ----------

export interface StateBadge {
  label: string
  variant: 'outline' | 'warning-light'
}

const PRIVATE_STATE_BADGE = new Map<PrivateLibraryState, StateBadge>([
  ['unopened', { label: '待设置口令', variant: 'outline' }],
  ['locked', { label: '已锁定', variant: 'outline' }],
  ['unlocked', { label: '已解锁', variant: 'outline' }],
  ['unavailable', { label: '暂不可用', variant: 'warning-light' }],
])

export function privateStateBadge(state: PrivateLibraryState): StateBadge {
  return PRIVATE_STATE_BADGE.get(state) ?? { label: '暂不可用', variant: 'warning-light' }
}

export function libraryKindLabel(kind: KnowledgeLibraryKind): string {
  return kind === 'private' ? '私人' : '共享'
}

export function libraryAccessLabel(canManage: boolean): string {
  return canManage ? '可维护' : '只读'
}

/** 选中库的一句可见范围说明：私人库说锁定规则，共享库说谁能看到、本人能做什么。 */
export function libraryScopeText(library: KnowledgeLibrary, expiresAt?: number): string {
  if (library.kind === 'private') {
    const clock = expiresAt === undefined ? '' : formatClock(expiresAt)
    return clock
      ? `只有你自己可见。将于 ${clock} 自动锁定，退出登录后也会立即锁定。`
      : `只有你自己可见。解锁后 ${PRIVATE_UNLOCK_MINUTES} 分钟内保持解锁，到期或退出登录后自动锁定。`
  }
  return library.canManage
    ? '共享知识库：所有获授权的成员都能检索并下载这里的资料。你可以上传和删除。'
    : '共享知识库：所有获授权的成员都能检索片段、下载原文。上传和删除由维护者负责。'
}

/** 本地时刻 HH:mm；无效时间返回空串。 */
export function formatClock(epochMs: number): string {
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

/**
 * 距离锁定还有多少毫秒。没有到期时刻或无效时返回 null：这时不排定时器，
 * 由服务端在到期后拒绝请求来兜底，避免客户端时钟偏快时反复清空、反复刷新。
 */
export function unlockRemainingMs(expiresAt: number | undefined, now: number): number | null {
  if (expiresAt === undefined || !Number.isFinite(expiresAt)) return null
  return Math.ceil(expiresAt - now)
}

export type LibraryRowAction = 'select' | 'current' | 'open' | 'unlock' | 'none'
export interface LibraryRowModel {
  key: string
  /** 待设置口令或暂不可用时没有库。 */
  library?: KnowledgeLibrary
  kind: KnowledgeLibraryKind
  name: string
  description?: string
  /** null：还没有可谈的权限（待设置口令、暂不可用）。 */
  canManage: boolean | null
  /** 只有私人库有状态；共享库为 null。 */
  state: StateBadge | null
  action: LibraryRowAction
}

/** 知识库表的行：第一行固定是私人库，后面是获授权的共享库。 */
export function libraryRows(libraries: KnowledgeLibrariesResult, selectedId: string | null): LibraryRowModel[] {
  const priv = libraries.private
  const base = {
    library: priv.library,
    key: priv.library?.id ?? 'private',
    kind: 'private' as const,
    name: priv.library?.name ?? DEFAULT_PRIVATE_LIBRARY_NAME,
    description: priv.library?.description,
  }
  let privateRow: LibraryRowModel
  switch (priv.state) {
    case 'unopened':
      privateRow = { ...base, state: privateStateBadge('unopened'), canManage: null, action: 'open' }
      break
    case 'locked':
      privateRow = { ...base, state: privateStateBadge('locked'), canManage: true, action: 'unlock' }
      break
    case 'unlocked':
      privateRow = priv.library
        ? { ...base, state: privateStateBadge('unlocked'), canManage: true, action: selectedId === priv.library.id ? 'current' : 'select' }
        : { ...base, state: privateStateBadge('unavailable'), canManage: null, action: 'none' }
      break
    default:
      privateRow = { ...base, state: privateStateBadge('unavailable'), canManage: null, action: 'none' }
  }
  return [
    privateRow,
    ...libraries.shared.map(library => ({
      library,
      key: library.id,
      kind: 'shared' as const,
      name: library.name,
      description: library.description,
      canManage: library.canManage,
      state: null,
      action: (selectedId === library.id ? 'current' : 'select') as LibraryRowAction,
    })),
  ]
}

/** 当前可用的库：私人库只在已解锁时可用，共享库按授权名单。找不到就是不可用。 */
export function findKnowledgeLibrary(libraries: KnowledgeLibrariesResult, libraryId: string | null): KnowledgeLibrary | null {
  if (!libraryId) return null
  const priv = libraries.private
  if (priv.state === 'unlocked' && priv.library?.id === libraryId) return priv.library
  return libraries.shared.find(library => library.id === libraryId) ?? null
}

/** 刷新后重新核对选择：私人库不再处于已解锁、或共享库已不在授权名单里，就不再保留这个选择。 */
export function keepKnowledgeSelection(selectedId: string | null, libraries: KnowledgeLibrariesResult): string | null {
  return findKnowledgeLibrary(libraries, selectedId)?.id ?? null
}

export type LibrariesApply =
  /** 选择仍然有效：内容原样保留。 */
  | { type: 'keep' }
  /** 服务端不再承认这个选择：内容清空。 */
  | { type: 'drop' }
  /** 刚设置口令或解锁成功：直接进入私人库（此前选着别的库也切过去）。 */
  | { type: 'pick'; libraryId: string }

/**
 * 列表刷新回来后对当前选择的处置。设置口令或解锁成功后的自动进入优先于其它判断：
 * 即使此刻还没有选择，或原来的选择已经失效，也要进入私人库。
 */
export function resolveLibrariesApply(
  selectedId: string | null,
  libraries: KnowledgeLibrariesResult,
  wantsPrivate: boolean,
): LibrariesApply {
  const priv = libraries.private
  if (wantsPrivate && priv.state === 'unlocked' && priv.library) return { type: 'pick', libraryId: priv.library.id }
  if (selectedId !== null && keepKnowledgeSelection(selectedId, libraries) === null) return { type: 'drop' }
  return { type: 'keep' }
}

/**
 * 第一次打开知识治理、私人库还没有设置口令时，直接弹出设置口令的窗口，不用再去找入口。
 * 每次进入页面只自动弹一次；关掉之后还能从列表里的「设置口令」重新打开。
 */
export function needsPrivateSetup(libraries: KnowledgeLibrariesResult | null, offered: boolean): boolean {
  return !offered && libraries !== null && libraries.private.state === 'unopened'
}

// ---------- 错误文案 ----------

/** 没有带 code 时，按 HTTP 状态推出最接近的语义码。 */
const STATUS_CODES: Record<number, string> = {
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  413: 'file_too_large',
  415: 'unsupported_file',
  429: 'rate_limited',
}

/**
 * 界面只显示这张表里的本地文案；服务端随错误返回的说明文字不进界面。
 * 键与服务端 KNOWLEDGE_ERRORS 的错误码一一对应，另加本地的 bad_response 与按 HTTP 状态推出的几个。
 */
const CODE_MESSAGES = new Map<string, string>([
  ['not_found', '资料或知识库不存在，或你已无权访问。请刷新知识库列表后重试'],
  ['knowledge_unavailable', '知识服务暂时不可用，请稍后重试；持续出现时请联系平台维护人员'],
  ['secure_transport_required', '当前连接不是安全传输，知识治理无法使用。请通过平台的 HTTPS 地址（或本机地址）打开后再试'],
  ['origin_rejected', '请求被判定为跨站访问，已拒绝。请从平台页面内操作，或刷新后重试'],
  ['login_required', '登录状态已失效，请重新登录'],
  ['session_required', '知识治理只支持网页登录会话，请从平台页面内操作'],
  ['password_change_required', '请先修改初始密码，再使用知识治理'],
  ['role_required', '当前账号不能使用这个入口'],
  ['invalid_request', '提交的内容不符合要求，请检查后重试'],
  ['invalid_file', '文件内容或名称不符合要求：请选择有效的 PDF、DOCX、TXT 或 Markdown 文件，文件名 5 到 180 个字符且不含特殊符号'],
  ['file_too_large', `单个文件不能超过 ${KNOWLEDGE_FILE_MAX_LABEL}，请压缩或拆分后再试`],
  ['invalid_passphrase', '口令不正确，请重新输入'],
  ['passphrase_reused', '口令不能与登录密码相同，请换一个'],
  ['rate_limited', '操作过于频繁，请稍后再试'],
  ['busy', '当前操作较多，请稍后重试'],
  ['library_exists', '我的知识库已经存在，请刷新后查看'],
  // 建库结果不明时要人工核对：界面不暗示它稍后会自己变好，也不引导重复提交。
  ['library_pending', '知识库的创建结果待核对，请不要重复提交，并联系平台维护人员'],
  ['document_limit', `这个知识库最多保存 ${KNOWLEDGE_DOCUMENT_LIMIT} 份资料，请先删除不再使用的资料`],
  ['duplicate_file', '这个文件已在知识库里，无需重复上传'],
  ['revision_conflict', '成员权限刚刚更新，请刷新后重试'],
  ['unauthorized', '登录状态已失效，请重新登录'],
  ['forbidden', '你没有权限执行这个操作'],
  ['unsupported_file', `不支持这种文件格式，仅支持 ${KNOWLEDGE_FILE_TYPE_LABEL}`],
  ['bad_response', '服务返回了无法识别的结果，请稍后重试'],
])

export function knowledgeErrorCode(error: unknown): string {
  if (!(error instanceof KnowledgeApiError)) return ''
  if (error.code) return error.code
  return STATUS_CODES[error.status] ?? ''
}

/**
 * 把一次失败翻成「发生了什么、接下来做什么」；不认识的错误用调用方给的兜底文案。
 * 断网（fetch 的 TypeError）另有一条文案，调用方可以换成更贴合这次操作的说明。
 */
export function knowledgeErrorMessage(
  error: unknown,
  fallback: string,
  network = '网络连接失败，请检查网络后重试',
): string {
  const known = CODE_MESSAGES.get(knowledgeErrorCode(error))
  if (known) return known
  if (error instanceof TypeError) return network
  return fallback
}

/**
 * 这些错误码说明服务端已经不再放行当前选择：私人库重新锁定、授权被撤、内容不存在，或登录态失效。
 * 私人库锁定时服务端返回的是 not_found，所以它也在这里。
 */
export function isAccessLostError(error: unknown): boolean {
  const code = knowledgeErrorCode(error)
  return code === 'not_found' || code === 'invalid_passphrase' || code === 'login_required'
    || code === 'session_required' || code === 'password_change_required' || code === 'role_required'
    || code === 'unauthorized' || code === 'forbidden'
}

// ---------- 进行中的操作 ----------

/** 同一时刻只进行一个写操作；界面据此禁用会互相干扰的入口。 */
export type MemberOperation = 'open' | 'unlock' | 'lock' | 'change' | 'upload' | 'remove' | null

// ---------- 请求代次 ----------

export interface RequestTicket {
  epoch: number
  sequence: number
}

export interface RequestLane {
  /** 发起一次读取并返回票据；同一条道上之后发起的读取会让它作废。 */
  begin(): RequestTicket
  /** 只取当前代次，不推进序列：给写入操作与定时器这类不需要排队的结果用。 */
  token(): number
  /** 切库、锁定、退出登录：这条道上在途的与之后到达的结果一律作废。 */
  invalidate(): void
  isCurrent(ticket: RequestTicket): boolean
  isLive(token: number): boolean
}

/**
 * 一条数据道的代次闸门。读取用 begin / isCurrent：新请求顶掉旧请求，切库或锁定后旧请求全部作废；
 * 写入用 token / isLive：只看发起之后内容有没有被清过。
 */
export function createRequestLane(): RequestLane {
  let epoch = 0
  let sequence = 0
  return {
    begin: () => ({ epoch, sequence: ++sequence }),
    token: () => epoch,
    invalidate: () => {
      epoch += 1
    },
    isCurrent: ticket => ticket.epoch === epoch && ticket.sequence === sequence,
    isLive: token => token === epoch,
  }
}
