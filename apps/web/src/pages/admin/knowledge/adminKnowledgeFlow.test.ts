import { describe, expect, it } from 'vitest'
import { normalizeLibrary, type KnowledgeGrant, type KnowledgeMember, type SharedLibrary } from './adminKnowledgeApi'
import {
  ACCESS_LABELS,
  adminKnowledgeReducer,
  applyGrantChange,
  canSaveGrants,
  canSubmitCreate,
  CREATE_LOCK_NOTES,
  createSubmitPlan,
  DEFAULT_ACCESS,
  grantCandidates,
  grantRowLabel,
  grantsSaveInput,
  GRANTS_NOTICES,
  ineligibleGrants,
  initialAdminKnowledgeState,
  libraryBadge,
  libraryLock,
  libraryLockHint,
  libraryLockText,
  listAnnouncement,
  MAX_GRANTS,
  memberLabel,
  validateLibraryFields,
  type AdminKnowledgeEvent,
  type AdminKnowledgeState,
  type GrantsEditing,
  type LibraryFieldErrors,
} from './adminKnowledgeFlow'

/**
 * 共享知识库管理页的状态流转（node 环境，不渲染组件）。
 * 页面组件只负责发请求与渲染，所以“什么时候能改、什么时候必须重新读取、什么时候不许再提交”都在这里锁定。
 */

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'

const members: KnowledgeMember[] = [
  { id: 2, username: 'wx100001', name: '张三' },
  { id: 3, username: 'wx100002', name: '李四' },
  { id: 4, username: 'wx100003', name: null },
  { id: 5, username: 'wx100004', name: '王五' },
]

const lib = (patch: Record<string, unknown> = {}): SharedLibrary => normalizeLibrary({
  id: A, name: '产品常见问题', description: '售前与售后的高频问题', kind: 'shared', revision: 3, state: 'ready', grants: [], ...patch,
})!

const load = (seq: number, libraries: SharedLibrary[] = [], list: KnowledgeMember[] = members, hidden = 0): AdminKnowledgeEvent =>
  ({ type: 'load-succeeded', seq, libraries, members: list, hidden })

/** 依次派发事件。保留传入状态的窄类型（如 editing() 的编辑态），断言里才能直接读授权行。 */
function run<S extends AdminKnowledgeState>(state: S, ...events: AdminKnowledgeEvent[]): S {
  return events.reduce(adminKnowledgeReducer, state as AdminKnowledgeState) as S
}

/** 页面已读过一次列表（请求号 1）。 */
const loaded = (libraries: SharedLibrary[] = [], list: KnowledgeMember[] = members) =>
  run(initialAdminKnowledgeState(), load(1, libraries, list))

/** 打开某个库的授权弹窗，并让那一次重新读取（请求号 2）成功返回 library。 */
const editing = (library: SharedLibrary = lib(), list: KnowledgeMember[] = members): AdminKnowledgeState & { grants: GrantsEditing } =>
  run(loaded([library], list), { type: 'open-grants', libraryId: library.id }, load(2, [library], list)) as AdminKnowledgeState & { grants: GrantsEditing }

const grant = (userId: number, access: KnowledgeGrant['access'] = 'read'): KnowledgeGrant => ({ userId, access })
/** 行按名称排序，与中文排序规则有关；比较内容时按 ID 排序，不锁定中文的先后。 */
const byId = (rows: readonly KnowledgeGrant[]) => [...rows].sort((a, b) => a.userId - b.userId)

describe('列表：加载、刷新与过期响应', () => {
  it('进入页面就请求一次列表；只认最新一次请求的结果', () => {
    const initial = initialAdminKnowledgeState()
    expect(initial.load).toEqual({ seq: 1, status: 'pending' })
    expect(initial.list.loaded).toBe(false)
    expect(listAnnouncement(initial)).toBe('正在加载共享库列表')

    // 刷新之后（请求号 2），上一次（请求号 1）的迟到结果整份丢弃。
    const refreshing = run(initial, { type: 'refresh' })
    expect(refreshing.load).toEqual({ seq: 2, status: 'pending' })
    expect(run(refreshing, load(1, [lib()]))).toBe(refreshing)

    const done = run(refreshing, load(2, [lib()], members, 2))
    expect(done.load).toEqual({ seq: 2, status: 'idle' })
    expect(done.list).toEqual({ loaded: true, libraries: [lib()], members, hidden: 2, error: null })
    expect(listAnnouncement(done)).toBe('')
    expect(listAnnouncement(run(done, { type: 'refresh' }))).toBe('正在刷新共享库列表')
  })

  it('首次加载失败：没有数据、带原因，重试后恢复', () => {
    const failed = run(initialAdminKnowledgeState(), { type: 'load-failed', seq: 1, message: '共享库列表加载失败，请稍后重试' })
    expect(failed.load.status).toBe('idle')
    expect(failed.list.loaded).toBe(false)
    expect(failed.list.error).toBe('共享库列表加载失败，请稍后重试')
    const retried = run(failed, { type: 'refresh' }, load(2, [lib()]))
    expect(retried.list).toEqual({ loaded: true, libraries: [lib()], members, hidden: 0, error: null })
  })

  it('已有数据时刷新失败：旧数据保留，并留下刷新失败的原因', () => {
    const state = run(loaded([lib()]), { type: 'refresh' }, { type: 'load-failed', seq: 2, message: '网络异常' })
    expect(state.list.libraries).toEqual([lib()])
    expect(state.list.error).toBe('网络异常')
    expect(state.load.status).toBe('idle')
    // 再刷新成功后提示消失。
    expect(run(state, { type: 'refresh' }, load(3, [lib()])).list.error).toBeNull()
  })
})

describe('新建共享库', () => {
  it('列表读出来之前不能打开；打开后是空表单，默认不授权任何成员', () => {
    expect(run(initialAdminKnowledgeState(), { type: 'open-create' }).create.open).toBe(false)
    const state = run(loaded(), { type: 'open-create' })
    expect(state.create).toMatchObject({ open: true, name: '', description: '', rows: [], errors: {}, busy: false, lock: null, failure: null })
    expect(canSubmitCreate(state.create)).toBe(true)
    // 空名称不发请求。
    expect(createSubmitPlan(state.create, members)).toEqual({ kind: 'invalid', errors: { name: '请输入名称' } })
  })

  it('字段校验与服务端同口径：名称 1–80、描述不超过 240，按码点计，不能有控制字符', () => {
    const valid = (fields: { name: string; description: string }) => expect(validateLibraryFields(fields)).toEqual({})
    const NAME_ERROR = '名称最多 80 个字'
    valid({ name: '知'.repeat(80), description: '' })
    valid({ name: '😀'.repeat(80), description: '' })
    valid({ name: '  产品常见问题  ', description: '字'.repeat(240) })
    expect(validateLibraryFields({ name: '字'.repeat(81), description: '' })).toEqual({ name: NAME_ERROR })
    expect(validateLibraryFields({ name: '😀'.repeat(81), description: '' })).toEqual({ name: NAME_ERROR })
    expect(validateLibraryFields({ name: '产品常见问题', description: '字'.repeat(241) })).toEqual({ description: '描述最多 240 个字' })
    expect(validateLibraryFields({ name: '   ', description: '' })).toEqual({ name: '请输入名称' })
    for (const control of ['\n', '\t', '\r']) {
      expect(validateLibraryFields({ name: `产品${control}问题`, description: '' }).name).toBe('名称里不能有换行或控制字符')
      expect(validateLibraryFields({ name: '产品常见问题', description: `第一行${control}第二行` }).description).toBe('描述里不能有换行或控制字符')
    }
  })

  it('选成员：只能从可授权名单里选，默认可读，不重复，最多 200 人', () => {
    const open = run(loaded(), { type: 'open-create' })
    const picked = run(open,
      { type: 'create-grants', change: { kind: 'add', userId: 2 } },
      { type: 'create-grants', change: { kind: 'add', userId: 2 } },
      { type: 'create-grants', change: { kind: 'add', userId: 999 } },
    )
    expect(picked.create.rows).toEqual([grant(2, DEFAULT_ACCESS)])
    expect(DEFAULT_ACCESS).toBe('read')
    expect(run(picked, { type: 'create-grants', change: { kind: 'access', userId: 2, access: 'manage' } }).create.rows).toEqual([grant(2, 'manage')])
    expect(run(picked, { type: 'create-grants', change: { kind: 'remove', userId: 2 } }).create.rows).toEqual([])
    expect(run(picked, { type: 'create-grants', change: { kind: 'clear' } }).create.rows).toEqual([])

    const many = Array.from({ length: MAX_GRANTS + 1 }, (_, index): KnowledgeMember => ({ id: index + 1, username: `u${index + 1}`, name: null }))
    let full = run(loaded([], many), { type: 'open-create' })
    for (const member of many) full = run(full, { type: 'create-grants', change: { kind: 'add', userId: member.id } })
    expect(full.create.rows).toHaveLength(MAX_GRANTS)
    expect(full.create.rows.some(row => row.userId === many[MAX_GRANTS].id)).toBe(false)
    expect(grantCandidates(many, full.create.rows)).toEqual([])
  })

  it('合法时提交裁掉首尾空白、只含名称、描述与授权的请求体', () => {
    const state = run(loaded(), { type: 'open-create' },
      { type: 'create-field', field: 'name', value: '  产品常见问题  ' },
      { type: 'create-field', field: 'description', value: ' 售前问题 ' },
      { type: 'create-grants', change: { kind: 'add', userId: 5 } },
      { type: 'create-grants', change: { kind: 'access', userId: 5, access: 'manage' } },
    )
    expect(createSubmitPlan(state.create, members)).toEqual({
      kind: 'submit',
      payload: { name: '产品常见问题', description: '售前问题', grants: [grant(5, 'manage')] },
    })
  })

  it('提交不合法时不给请求体；改过的字段清掉自己的错误；提交中不能关闭', () => {
    const invalid = run(loaded(), { type: 'open-create' }, { type: 'create-field', field: 'name', value: '字'.repeat(81) })
    const plan = createSubmitPlan(invalid.create, members)
    expect(plan.kind).toBe('invalid')
    if (plan.kind !== 'invalid') throw new Error('应为校验失败')
    const shown = run(invalid, { type: 'create-errors', errors: plan.errors })
    expect(shown.create.errors).toEqual({ name: '名称最多 80 个字' })
    expect(run(shown, { type: 'create-field', field: 'name', value: '产品常见问题' }).create.errors).toEqual({ name: undefined })
    expect(run(shown, { type: 'create-field', field: 'description', value: '说明' }).create.errors).toEqual({ name: '名称最多 80 个字' })
    const busy = run(shown, { type: 'create-started' })
    expect(busy.create.busy).toBe(true)
    expect(canSubmitCreate(busy.create)).toBe(false)
    expect(run(busy, { type: 'close-create' }).create.open).toBe(true)
    expect(run(busy, { type: 'create-field', field: 'name', value: 'x' }).create.name).toBe('字'.repeat(81))
  })

  it('新建成功：关闭弹窗并重新读取列表', () => {
    const state = run(loaded(), { type: 'open-create' }, { type: 'create-field', field: 'name', value: '产品常见问题' }, { type: 'create-started' })
    const done = run(state, { type: 'create-succeeded' })
    expect(done.create.open).toBe(false)
    expect(done.load).toEqual({ seq: 2, status: 'pending' })
  })

  it('被明确拒绝（如重名）：留在弹窗里显示服务端说明，改一改还能再提交', () => {
    const state = run(loaded(), { type: 'open-create' }, { type: 'create-field', field: 'name', value: '产品常见问题' }, { type: 'create-started' })
    const rejected = run(state, {
      type: 'create-failed', failure: { kind: 'error', message: '知识库已存在，请刷新后查看', uncertain: false },
    })
    expect(rejected.create).toMatchObject({ open: true, busy: false, lock: null, failure: { kind: 'error', message: '知识库已存在，请刷新后查看' } })
    expect(rejected.create.name).toBe('产品常见问题')
    expect(rejected.load.status).toBe('idle')
    expect(canSubmitCreate(rejected.create)).toBe(true)
    // 服务端明确答复的 5xx（如暂不可用）同理：不当作结果未确认。
    const unavailable = run(state, {
      type: 'create-failed', failure: { kind: 'error', message: '知识治理暂不可用，请稍后重试', uncertain: false },
    })
    expect(unavailable.create.lock).toBeNull()
  })

  it('library_pending：锁住表单、提示联系维护人员并刷新列表，不能再次提交', () => {
    const state = run(loaded(), { type: 'open-create' },
      { type: 'create-field', field: 'name', value: '产品常见问题' },
      { type: 'create-grants', change: { kind: 'add', userId: 2 } },
      { type: 'create-started' },
    )
    const pending = run(state, { type: 'create-failed', failure: { kind: 'pending', message: '等待上游确认', uncertain: false } })
    expect(pending.create).toMatchObject({ open: true, busy: false, lock: 'pending' })
    expect(pending.load).toEqual({ seq: 2, status: 'pending' })
    expect(canSubmitCreate(pending.create)).toBe(false)
    expect(createSubmitPlan(pending.create, members)).toEqual({ kind: 'blocked' })
    // 锁定后改字段、改成员、再次开始提交都不生效：表单里留着刚才的内容供核对。
    const after = run(pending,
      { type: 'create-field', field: 'name', value: '换个名字' },
      { type: 'create-grants', change: { kind: 'clear' } },
      { type: 'create-started' },
    )
    expect(after.create).toBe(pending.create)
    expect(CREATE_LOCK_NOTES.pending.description).toContain('请联系维护人员')
    expect(CREATE_LOCK_NOTES.pending.description).toContain('不再提交')
    // 关闭再打开是一份新的空表单。
    const reopened = run(after, { type: 'close-create' }, { type: 'open-create' })
    expect(reopened.create).toMatchObject({ open: true, name: '', description: '', rows: [], lock: null, failure: null })
    expect(canSubmitCreate(reopened.create)).toBe(true)
  })

  it('结果未确认（断网、没有错误码的 5xx）：同样锁住，提示先确认是否已创建', () => {
    const state = run(loaded(), { type: 'open-create' }, { type: 'create-field', field: 'name', value: '产品常见问题' }, { type: 'create-started' })
    const uncertain = run(state, { type: 'create-failed', failure: { kind: 'error', message: '新建共享库失败，请稍后重试', uncertain: true } })
    expect(uncertain.create.lock).toBe('uncertain')
    expect(uncertain.load.status).toBe('pending')
    expect(createSubmitPlan(uncertain.create, members)).toEqual({ kind: 'blocked' })
    expect(CREATE_LOCK_NOTES.uncertain.description).toContain('刷新列表')
  })
})

describe('成员授权弹窗', () => {
  it('只给已就绪、数据完整的库打开；打开时重新读取列表（没有单独的详情接口）', () => {
    const pending = lib({ id: C, state: 'pending' })
    const broken = lib({ id: B, grants: [{ userId: 2, access: 'write' }] })
    const state = loaded([pending, broken, lib()])
    expect(run(state, { type: 'open-grants', libraryId: pending.id })).toBe(state)
    expect(run(state, { type: 'open-grants', libraryId: broken.id })).toBe(state)
    // 列表里没有这个库（或列表还没读出来）时不打开。
    const empty = loaded()
    expect(run(empty, { type: 'open-grants', libraryId: A })).toBe(empty)
    const opening = run(state, { type: 'open-grants', libraryId: A })
    expect(opening.grants).toEqual({ libraryId: A, libraryName: '产品常见问题', phase: 'loading', reason: 'open', seq: 2 })
    expect(opening.load).toEqual({ seq: 2, status: 'pending' })
  })

  it('读取成功后进入编辑：授权行与版本号都来自这次读取，按名称排序', () => {
    const library = lib({ revision: 7, grants: [grant(5, 'manage'), grant(2), grant(4)] })
    const state = editing(library)
    expect(state.grants).toMatchObject({
      phase: 'editing', libraryId: A, libraryName: '产品常见问题', lock: null, revision: 7, notice: null, busy: false, failure: null,
    })
    expect(state.grants.rows.map(row => row.userId).sort()).toEqual([2, 4, 5])
    expect(canSaveGrants(state.grants, members)).toBe(true)
    expect(grantsSaveInput(state.grants, members)).toEqual({ revision: 7, grants: state.grants.rows })
  })

  it('读取失败时不允许编辑与保存；重试成功后恢复', () => {
    const opening = run(loaded([lib()]), { type: 'open-grants', libraryId: A })
    const failed = run(opening, { type: 'load-failed', seq: 2, message: '网络异常' })
    expect(failed.grants).toMatchObject({ phase: 'failed', message: '网络异常', retryable: true })
    // 过期的读取结果不会让弹窗进入编辑。
    expect(run(failed, load(2, [lib()]))).toBe(failed)
    expect(run(failed, { type: 'grants-change', change: { kind: 'add', userId: 2 } })).toBe(failed)
    expect(run(failed, { type: 'grants-started' })).toBe(failed)
    const retried = run(failed, { type: 'reload-grants' })
    expect(retried.grants).toMatchObject({ phase: 'loading', seq: 3 })
    expect(retried.load.status).toBe('pending')
    expect(run(retried, load(3, [lib()])).grants).toMatchObject({ phase: 'editing', revision: 3 })
  })

  it('重新读取时库已不在列表里：按失败处理且不再提供重试', () => {
    const opening = run(loaded([lib()]), { type: 'open-grants', libraryId: A })
    const gone = run(opening, load(2, []))
    expect(gone.grants).toMatchObject({ phase: 'failed', retryable: false })
    expect(run(gone, { type: 'reload-grants' })).toBe(gone)
    // 仍然可以关闭。
    expect(run(gone, { type: 'close-grants' }).grants).toBeNull()
  })

  it('编辑只改草稿：添加、改权限、移除、全部移除', () => {
    const state = editing(lib({ grants: [grant(2)] }))
    const added = run(state,
      { type: 'grants-change', change: { kind: 'add', userId: 5 } },
      { type: 'grants-change', change: { kind: 'add', userId: 999 } },
      { type: 'grants-change', change: { kind: 'access', userId: 5, access: 'manage' } },
    )
    expect(byId(added.grants.rows)).toEqual([grant(2), grant(5, 'manage')])
    expect(run(added, { type: 'grants-change', change: { kind: 'remove', userId: 2 } }).grants.rows).toEqual([grant(5, 'manage')])
    // 清空之后仍然可以保存：保存空列表就是收回全部授权。
    const cleared = run(added, { type: 'grants-change', change: { kind: 'clear' } })
    expect(cleared.grants.rows).toEqual([])
    expect(grantsSaveInput(cleared.grants, members)).toEqual({ revision: 3, grants: [] })
  })

  it('保存成功：关闭弹窗并重新读取列表', () => {
    const state = run(editing(lib({ grants: [grant(2)] })), { type: 'grants-change', change: { kind: 'clear' } }, { type: 'grants-started' })
    expect(state.grants).toMatchObject({ busy: true })
    expect(canSaveGrants(state.grants, members)).toBe(false)
    expect(run(state, { type: 'close-grants' }).grants).toBe(state.grants)
    expect(run(state, { type: 'grants-change', change: { kind: 'add', userId: 5 } })).toBe(state)
    const done = run(state, { type: 'grants-succeeded' })
    expect(done.grants).toBeNull()
    expect(done.load).toEqual({ seq: 3, status: 'pending' })
  })

  it('保存被明确拒绝：留在弹窗显示原因，可以继续修改后再保存', () => {
    const state = run(editing(), { type: 'grants-started' })
    const rejected = run(state, { type: 'grants-failed', failure: { kind: 'error', message: '当前操作较多，请稍后再试', uncertain: false } })
    expect(rejected.grants).toMatchObject({ phase: 'editing', busy: false, failure: { kind: 'error', message: '当前操作较多，请稍后再试' } })
    expect(canSaveGrants(rejected.grants, members)).toBe(true)
  })

  it('revision_conflict：丢掉过期草稿并重新读取，显示的是服务端最新授权，不拿旧版本号重试', () => {
    const mine = run(editing(lib({ revision: 3 })),
      { type: 'grants-change', change: { kind: 'add', userId: 2 } },
      { type: 'grants-change', change: { kind: 'add', userId: 3 } },
      { type: 'grants-started' },
    )
    const conflict = run(mine, { type: 'grants-failed', failure: { kind: 'conflict', message: '授权已被改过', uncertain: false } })
    expect(conflict.grants).toMatchObject({ phase: 'loading', reason: 'conflict', seq: 3 })
    expect(conflict.load).toEqual({ seq: 3, status: 'pending' })
    // 重新读取完成之前不能保存：否则会带着过期的版本号再发一次。
    expect(run(conflict, { type: 'grants-started' })).toBe(conflict)
    expect(run(conflict, { type: 'grants-change', change: { kind: 'clear' } })).toBe(conflict)
    expect(grantsSaveInput(conflict.grants, members)).toBeNull()

    // 别人在这期间改了授权并把版本号推到 5。
    const fresh = lib({ revision: 5, grants: [grant(5, 'manage')] })
    const settled = run(conflict, load(3, [fresh]))
    expect(settled.grants).toMatchObject({
      phase: 'editing', revision: 5, notice: 'conflict', lock: null, busy: false, failure: null,
    })
    // 我的改动没有被悄悄叠加到新授权上。
    expect(settled.grants.rows).toEqual([grant(5, 'manage')])
    expect(grantsSaveInput(settled.grants, members)).toEqual({ revision: 5, grants: [grant(5, 'manage')] })
    expect(GRANTS_NOTICES.conflict.description).toContain('没有保存')
    // 再改一次，提示清掉。
    expect(run(settled, { type: 'grants-change', change: { kind: 'remove', userId: 5 } }).grants).toMatchObject({ notice: null, rows: [] })
  })

  it('冲突后重新读取失败：给出重试，读成之后仍然提示上一次没有保存', () => {
    const conflict = run(run(editing(), { type: 'grants-started' }), { type: 'grants-failed', failure: { kind: 'conflict', message: '', uncertain: false } })
    const failed = run(conflict, { type: 'load-failed', seq: 3, message: '网络异常' })
    expect(failed.grants).toMatchObject({ phase: 'failed', retryable: true, message: '网络异常' })
    expect(grantsSaveInput(failed.grants, members)).toBeNull()
    const settled = run(failed, { type: 'reload-grants' }, load(4, [lib()]))
    expect(settled.grants).toMatchObject({ phase: 'editing', revision: 3, notice: 'conflict' })
  })

  it('冲突后发现库在等待上游确认：锁定为只读并提示，不能保存', () => {
    const conflict = run(run(editing(), { type: 'grants-started' }), { type: 'grants-failed', failure: { kind: 'conflict', message: '', uncertain: false } })
    const locked = run(conflict, load(3, [lib({ state: 'pending', grants: [grant(2, 'manage')] })]))
    expect(locked.grants).toMatchObject({ phase: 'editing', lock: 'pending', revision: null })
    expect(locked.grants.rows).toEqual([grant(2, 'manage')])
    expect(canSaveGrants(locked.grants, members)).toBe(false)
    expect(grantsSaveInput(locked.grants, members)).toBeNull()
    // 锁定时不接受任何改动，也不能开始保存。
    expect(run(locked, { type: 'grants-change', change: { kind: 'clear' } })).toBe(locked)
    expect(run(locked, { type: 'grants-started' })).toBe(locked)
    expect(libraryLockText('pending')).toContain('上游确认')
    // 上游确认之后可以主动重新读取，读到已就绪就恢复编辑；这是新的一次打开，旧的提示随之清掉。
    const recovered = run(locked, { type: 'reload-grants' }, load(4, [lib({ revision: 4, state: 'ready' })]))
    expect(recovered.grants).toMatchObject({ phase: 'editing', lock: null, revision: 4, notice: null })
    expect(canSaveGrants(recovered.grants, members)).toBe(true)
  })

  it('保存遇到 library_pending：重新读取并提示这次没有保存', () => {
    const waiting = run(run(editing(), { type: 'grants-started' }), { type: 'grants-failed', failure: { kind: 'pending', message: '', uncertain: false } })
    expect(waiting.grants).toMatchObject({ phase: 'loading', reason: 'pending', seq: 3 })
    const settled = run(waiting, load(3, [lib({ revision: 4 })]))
    expect(settled.grants).toMatchObject({ phase: 'editing', revision: 4, notice: 'pending' })
    expect(GRANTS_NOTICES.pending.description).toContain('上游确认')
  })

  it('授权里有已不在可授权名单的成员：照常显示，保存前必须移除', () => {
    const state = editing(lib({ grants: [grant(2), grant(7, 'manage')] }))
    expect(ineligibleGrants(state.grants.rows, members)).toEqual([grant(7, 'manage')])
    expect(grantRowLabel(7, members)).toBe('已不在可授权名单（ID 7）')
    expect(canSaveGrants(state.grants, members)).toBe(false)
    expect(grantsSaveInput(state.grants, members)).toBeNull()
    const removed = run(state, { type: 'grants-change', change: { kind: 'remove', userId: 7 } })
    expect(grantsSaveInput(removed.grants, members)).toEqual({ revision: 3, grants: [grant(2)] })
    // 名单外的成员不能重新加回来。
    expect(run(removed, { type: 'grants-change', change: { kind: 'add', userId: 7 } }).grants.rows).toEqual([grant(2)])
  })

  it('新建时名单发生变化、草稿里留下已不在名单的成员：不提交，并提示先移除', () => {
    const state = run(loaded(), { type: 'open-create' },
      { type: 'create-grants', change: { kind: 'add', userId: 5 } },
      { type: 'create-field', field: 'name', value: '产品常见问题' },
      // 选人之后列表重新读过，王五已不在可授权名单里。
      { type: 'refresh' },
      load(2, [], [members[0]]),
    )
    expect(state.create.rows).toEqual([grant(5)])
    expect(createSubmitPlan(state.create, [members[0]])).toEqual({ kind: 'invalid', errors: { grants: '有 1 名成员已不在可授权名单，请先移除再提交' } })
    const errors: LibraryFieldErrors = { grants: '有 1 名成员已不在可授权名单，请先移除再提交' }
    expect(run(state, { type: 'create-errors', errors }).create.errors).toEqual(errors)
    const removed = run(state, { type: 'create-grants', change: { kind: 'remove', userId: 5 } })
    expect(createSubmitPlan(removed.create, [members[0]])).toMatchObject({ kind: 'submit' })
  })

  it('同一次请求的结果只认一次：失败之后同一请求号的成功响应不会再改变状态', () => {
    const opening = run(loaded([lib()]), { type: 'open-grants', libraryId: A })
    const failed = run(opening, { type: 'load-failed', seq: 2, message: '网络异常' })
    expect(run(failed, load(2, [lib({ grants: [grant(2)] })]))).toBe(failed)
    const settledList = loaded()
    expect(run(settledList, load(1, [lib()]))).toBe(settledList)
  })

  it('编辑期间来了新的列表数据：只同步“能不能改”，草稿与版本号不动', () => {
    const mine = run(editing(lib({ grants: [grant(2)] })), { type: 'grants-change', change: { kind: 'remove', userId: 2 } })
    const refreshed = run(mine, { type: 'refresh' }, load(3, [lib({ state: 'pending' })]))
    expect(refreshed.grants).toMatchObject({ phase: 'editing', lock: 'pending', revision: 3, rows: [] })
    const same = run(mine, { type: 'refresh' }, load(3, [lib()]))
    expect(same.grants).toBe(mine.grants)
  })
})

describe('列表行上的状态与名称', () => {
  it('待核对显示警告徽章并说明原因；已就绪是中性徽章；授权数据异常是危险徽章', () => {
    expect(libraryBadge(lib())).toEqual({ variant: 'outline', label: '已就绪' })
    expect(libraryBadge(lib({ state: 'pending' }))).toEqual({ variant: 'warning-light', label: '待核对' })
    expect(libraryLock(lib({ state: 'pending' }))).toBe('pending')
    expect(libraryLockHint('pending')).toBe('待核对后可授权')
    expect(libraryLockText('pending')).toContain('核对之后才能修改授权')
    const broken = lib({ grants: [{ userId: 2, access: 'write' }] })
    expect(libraryBadge(broken)).toEqual({ variant: 'destructive-light', label: '数据异常' })
    expect(libraryLock(broken)).toBe('unrecognized')
    expect(libraryLockHint('unrecognized')).toBe('暂不能修改授权')
    expect(libraryLockText('unrecognized')).toContain('维护人员')
    for (const patch of [{ revision: 0 }, { revision: undefined }, { grants: 'nope' }]) {
      expect(libraryLock(lib(patch))).toBe('unrecognized')
    }
  })

  it('成员名称：有姓名时“姓名（工号）”，否则只用工号；权限级别是中文', () => {
    expect(memberLabel(members[0])).toBe('张三（wx100001）')
    expect(memberLabel(members[2])).toBe('wx100003')
    expect(memberLabel({ username: 'wx100009', name: '  ' })).toBe('wx100009')
    expect(grantRowLabel(3, members)).toBe('李四（wx100002）')
    expect(ACCESS_LABELS).toEqual({ read: '可读', manage: '可管理' })
  })

  it('可添加的候选：去掉已授权的，按名称排序；只改草稿的纯函数与界面一致', () => {
    const ascii: KnowledgeMember[] = [
      { id: 10, username: 'u10', name: 'carol' },
      { id: 11, username: 'u11', name: 'alice' },
      { id: 12, username: 'u12', name: null },
      { id: 13, username: 'u2', name: null },
    ]
    expect(grantCandidates(ascii, []).map(member => member.id)).toEqual([11, 10, 13, 12])
    expect(grantCandidates(ascii, [grant(11)]).map(member => member.id)).toEqual([10, 13, 12])
    expect(grantCandidates(members, [grant(2), grant(3), grant(4), grant(5)])).toEqual([])
    expect(applyGrantChange([], { kind: 'add', userId: 5 }, members)).toEqual([grant(5)])
    expect(applyGrantChange([grant(5)], { kind: 'access', userId: 5, access: 'owner' as never }, members)).toEqual([grant(5)])
  })
})
