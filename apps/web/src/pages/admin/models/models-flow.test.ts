import { describe, expect, it } from 'vitest'
import {
  applySaveResponse,
  buildCardPayload,
  cardMarker,
  cardSummary,
  cardsFromConfig,
  createModelRow,
  createProviderDraft,
  defaultRefFor,
  describeSaveError,
  draftFromProvider,
  errorCode,
  fromK,
  hasUnsavedChanges,
  isCardDirty,
  isCardDirtyInState,
  mergePolledConfig,
  newCardUid,
  nextCardUid,
  persistedDefaultRef,
  removeApiImpact,
  removeApiLockReason,
  removingModelClearsDefault,
  replaceWithServer,
  saveOutcome,
  savedCardUid,
  toK,
  validateDraft,
} from './models-flow'
import type { ApiConfig, ApiProvider, ApiProviderDraft, CardDraft, DefaultRef, ModelRow, PersistedState } from './models-flow'

/** 模型配置页纯逻辑口径锁定（node 环境，不渲染组件、不依赖 DOM）。 */

const K = 1024

function model(id: string, patch: Partial<ModelRow> = {}): ModelRow {
  return { id, contextWindow: 128 * K, maxInput: 120 * K, maxOutput: 16 * K, input: ['text'], ...patch }
}

function provider(id: string, patch: Partial<ApiProvider> = {}): ApiProvider {
  return {
    id,
    name: id,
    baseUrl: `http://${id}.example/v1`,
    api: 'openai-completions',
    models: [model('m1')],
    apiKeySet: false,
    apiKeyMask: '',
    ...patch,
  }
}

function baseline(providers: ApiProvider[], defaultModel: DefaultRef = null, revision = 'rev-1'): PersistedState {
  return { config: { providers, defaultModel }, revision }
}

function savedCard(p: ApiProvider): CardDraft {
  return { uid: savedCardUid(p.id), isNew: false, baselineId: p.id, draft: draftFromProvider(p) }
}

function newCard(patch: Partial<ApiProviderDraft> = {}, uid = newCardUid(1)): CardDraft {
  return { uid, isNew: true, draft: { ...createProviderDraft(), ...patch } }
}

function draft(id = 'alpha'): ApiProviderDraft {
  return { id, name: 'Alpha', baseUrl: `http://${id}.example/v1`, api: 'openai-completions', models: [model('m1')] }
}

function card(d: ApiProviderDraft): CardDraft {
  return { uid: savedCardUid(d.id || 'draft'), isNew: false, draft: d }
}

describe('K 换算', () => {
  it('toK 保留两位以内小数，fromK 由 K 还原 token', () => {
    expect(toK(1024)).toBe(1)
    expect(toK(131072)).toBe(128)
    expect(toK(512)).toBe(0.5)
    expect(toK(0)).toBe(0)
    expect(fromK('128')).toBe(131072)
    expect(fromK('0.5')).toBe(512)
    expect(Number.isNaN(fromK('abc'))).toBe(true)
  })
})

describe('脏检测：只比后端会落盘的规范字段', () => {
  it('未改动的已保存卡不脏；密钥状态与行 key 不参与 diff', () => {
    const base = provider('alpha', { name: 'alpha', apiKeySet: true, apiKeyMask: '••••••••' })
    const d = draftFromProvider(base)
    expect(isCardDirty(d, base)).toBe(false)
    expect(isCardDirty({ ...d, apiKeySet: false, apiKeyMask: '' }, base)).toBe(false)
    expect(isCardDirty({ ...d, models: d.models.map((m) => ({ ...m, rowKey: 'another-row' })) }, base)).toBe(false)
  })

  it('显示名称 / 地址 / 协议 / 模型字段变化算脏', () => {
    const base = provider('alpha', { name: 'Alpha' })
    const clean = draftFromProvider(base)
    expect(isCardDirty({ ...clean, name: 'Alpha 2' }, base)).toBe(true)
    expect(isCardDirty({ ...clean, baseUrl: 'http://other.example/v1' }, base)).toBe(true)
    expect(isCardDirty({ ...clean, api: 'anthropic-messages' }, base)).toBe(true)
    expect(isCardDirty({ ...clean, models: [{ ...clean.models[0], contextWindow: 64 * K }] }, base)).toBe(true)
    expect(isCardDirty({ ...clean, models: [{ ...clean.models[0], name: '挂名' }] }, base)).toBe(true)
    expect(isCardDirty({ ...clean, models: [{ ...clean.models[0], supportsReasoningEffort: true }] }, base)).toBe(true)
  })

  it('地址尾斜杠、name 空回退 id、input 默认 text、reasoning 关闭时的残留字段不算脏', () => {
    const base = provider('alpha', { name: 'alpha' })
    const clean = draftFromProvider(base)
    expect(isCardDirty({ ...clean, name: '  ' }, base)).toBe(false)
    expect(isCardDirty({ ...clean, baseUrl: 'http://alpha.example/v1///' }, base)).toBe(false)
    expect(isCardDirty({ ...clean, models: [{ ...clean.models[0], input: undefined }] }, base)).toBe(false)
    expect(isCardDirty({ ...clean, models: [{ ...clean.models[0], reasoning: false, reasoningEfforts: ['high'], defaultEffort: 'high' }] }, base)).toBe(false)
  })

  it('新输入密钥 / clearKey / removed / 新增卡算脏', () => {
    const base = provider('alpha', { apiKeySet: true })
    const clean = draftFromProvider(base)
    expect(isCardDirty({ ...clean, apiKey: 'sk-new' }, base)).toBe(true)
    expect(isCardDirty({ ...clean, clearKey: true }, base)).toBe(true)
    expect(isCardDirty({ ...clean, removed: true }, base)).toBe(true)
    expect(isCardDirty(createProviderDraft(), undefined)).toBe(true)
  })
})

describe('卡片标记', () => {
  it('新增卡显示新增，已保存有改动显示已编辑，保存成功后清除', () => {
    const base = provider('alpha')
    expect(cardMarker(createProviderDraft())).toBe('新增')
    const dirty = draftFromProvider(base)
    expect(cardMarker(dirty, base)).toBeNull()
    dirty.name = 'Alpha 2'
    expect(cardMarker(dirty, base)).toBe('已编辑')

    const state = { baseline: baseline([base]), cards: [savedCard(base)] }
    const cardA = state.cards[0]
    cardA.draft.name = 'Alpha 2'
    const server = provider('alpha', { name: 'Alpha 2' })
    const result = applySaveResponse(state, cardA.uid, {
      config: { providers: [server], defaultModel: null },
      revision: 'rev-2',
    })
    const after = result.state.cards[0]
    expect(after.draft.name).toBe('Alpha 2')
    expect(cardMarker(after.draft, server)).toBeNull()
  })
})

describe('按卡保存 payload：只提交目标卡', () => {
  it('其他卡的未保存草稿不写入、其密钥字段不进入 payload', () => {
    const a = provider('alpha', { name: 'Alpha', apiKeySet: true, apiKeyMask: '••••••••' })
    const b = provider('beta')
    const base = baseline([a, b], { provider: 'alpha', model: 'm1' })
    const cardA = savedCard(a)
    const cardB = savedCard(b)
    cardA.draft.name = 'Alpha 2'
    cardB.draft.baseUrl = 'http://changed.example/v1'
    cardB.draft.apiKey = 'sk-beta-unsaved'

    const payload = buildCardPayload({ baseline: base, cards: [cardA, cardB], targetUid: cardA.uid })
    expect(payload).not.toBeNull()
    expect(payload!.expectedRevision).toBe('rev-1')
    expect(payload!.providers.map((p) => p.id)).toEqual(['alpha', 'beta'])
    expect(payload!.providers[0].name).toBe('Alpha 2')
    expect(payload!.providers[1].baseUrl).toBe(b.baseUrl)
    expect(payload!.providers[1].name).toBe(b.name)
    expect(payload!.providers[1]).not.toHaveProperty('apiKey')
    expect(payload!.providers[1]).not.toHaveProperty('apiKeySet')
    expect(payload!.providers[1]).not.toHaveProperty('apiKeyMask')
    expect(payload!.providers[1]).not.toHaveProperty('baselineId')
    expect(payload!.providers[1]).not.toHaveProperty('isNew')
    expect(payload!.providers[1]).not.toHaveProperty('removed')
    expect(payload!.providers[1]).not.toHaveProperty('uid')
    expect(payload!.providers[1].models[0]).not.toHaveProperty('rowKey')
  })

  it('已保存卡只有新输入密钥才发送 apiKey；clearKey 才发送清除标记', () => {
    const a = provider('alpha', { apiKeySet: true, apiKeyMask: '••••••••' })
    const base = baseline([a])
    const cardA = savedCard(a)
    expect(buildCardPayload({ baseline: base, cards: [cardA], targetUid: cardA.uid })!.providers[0]).not.toHaveProperty('apiKey')
    expect(buildCardPayload({ baseline: base, cards: [cardA], targetUid: cardA.uid })!.providers[0]).not.toHaveProperty('clearKey')

    cardA.draft.apiKey = '  sk-alpha-new  '
    expect(buildCardPayload({ baseline: base, cards: [cardA], targetUid: cardA.uid })!.providers[0].apiKey).toBe('sk-alpha-new')

    cardA.draft.apiKey = ''
    cardA.draft.clearKey = true
    const cleared = buildCardPayload({ baseline: base, cards: [cardA], targetUid: cardA.uid })!.providers[0]
    expect(cleared).not.toHaveProperty('apiKey')
    expect(cleared.clearKey).toBe(true)
  })

  it('保存任意卡都保留 supportsReasoningEffort 兼容开关（即使未开推理）', () => {
    const a = provider('alpha', { models: [model('m1', { supportsReasoningEffort: true })] })
    const b = provider('beta')
    const base = baseline([a, b])
    const cardB = savedCard(b)
    cardB.draft.name = 'Beta 2'
    const payload = buildCardPayload({ baseline: base, cards: [savedCard(a), cardB], targetUid: cardB.uid })!
    expect(payload.providers[0].models[0].supportsReasoningEffort).toBe(true)
    expect(payload.providers[0].models[0]).not.toHaveProperty('reasoning')
  })

  it('改名只带 previousId，且默认引用迁移到新 provider id', () => {
    const a = provider('alpha')
    const b = provider('beta')
    const base = baseline([a, b], { provider: 'alpha', model: 'm1' })
    const cardA = savedCard(a)
    cardA.draft.id = 'alpha-2'
    cardA.draft.name = 'Alpha 2'

    const payload = buildCardPayload({ baseline: base, cards: [cardA, savedCard(b)], targetUid: cardA.uid })!
    expect(payload.providers[0].id).toBe('alpha-2')
    expect(payload.providers[0].previousId).toBe('alpha')
    expect(Object.keys(payload.providers[0]).sort()).toEqual(['api', 'baseUrl', 'id', 'models', 'name', 'previousId'])
    expect(payload.defaultModel).toEqual({ provider: 'alpha-2', model: 'm1' })
  })

  it('新增卡追加在末尾并可携带 apiKey；空配置也能保存第一张卡', () => {
    const a = provider('alpha')
    const base = baseline([a])
    const n = newCard({
      id: 'gamma',
      name: 'Gamma',
      baseUrl: 'http://gamma.example/v1',
      api: 'anthropic-messages',
      models: [model('g1')],
      apiKey: 'sk-gamma',
    }, newCardUid(7))
    const payload = buildCardPayload({ baseline: base, cards: [savedCard(a), n], targetUid: n.uid })!
    expect(payload.providers.map((p) => p.id)).toEqual(['alpha', 'gamma'])
    expect(payload.providers[1].apiKey).toBe('sk-gamma')
    expect(payload.providers[1]).not.toHaveProperty('previousId')

    const emptyBase: PersistedState = { config: { providers: [], defaultModel: null }, revision: 'empty' }
    const first = newCard({ id: 'first', baseUrl: 'http://first.example/v1', models: [model('f1')] })
    const firstPayload = buildCardPayload({ baseline: emptyBase, cards: [first], targetUid: first.uid })!
    expect(firstPayload.providers.map((p) => p.id)).toEqual(['first'])
    expect(firstPayload.defaultModel).toBeNull()
  })

  it('删除已保存卡：从基线移除且默认引用清空；删除非默认卡不影响默认', () => {
    const a = provider('alpha')
    const b = provider('beta')
    const base = baseline([a, b], { provider: 'alpha', model: 'm1' })

    const cardA = savedCard(a)
    cardA.draft.removed = true
    const deletedDefault = buildCardPayload({ baseline: base, cards: [cardA, savedCard(b)], targetUid: cardA.uid })!
    expect(deletedDefault.providers.map((p) => p.id)).toEqual(['beta'])
    expect(deletedDefault.defaultModel).toBeNull()

    const cardB = savedCard(b)
    cardB.draft.removed = true
    const deletedOther = buildCardPayload({ baseline: base, cards: [savedCard(a), cardB], targetUid: cardB.uid })!
    expect(deletedOther.providers.map((p) => p.id)).toEqual(['alpha'])
    expect(deletedOther.defaultModel).toEqual({ provider: 'alpha', model: 'm1' })
  })

  it('新增卡标记待删除时返回 null（页面直接移除，不写服务端）', () => {
    const n = newCard({ id: 'temp', baseUrl: 'http://temp.example/v1' })
    n.draft.removed = true
    const base: PersistedState = { config: { providers: [], defaultModel: null }, revision: 'empty' }
    expect(buildCardPayload({ baseline: base, cards: [n], targetUid: n.uid })).toBeNull()
  })

  it('默认模型被本次保存移除时置空；显式默认引用非法则报错', () => {
    const a = provider('alpha')
    const base = baseline([a], { provider: 'alpha', model: 'm1' })
    const cardA = savedCard(a)
    cardA.draft.models = []
    const payload = buildCardPayload({ baseline: base, cards: [cardA], targetUid: cardA.uid })!
    expect(payload.defaultModel).toBeNull()

    const clean = savedCard(a)
    expect(() => buildCardPayload({
      baseline: base,
      cards: [clean],
      targetUid: clean.uid,
      defaultRef: { provider: 'alpha', model: 'missing' },
    })).toThrow('默认模型 alpha/missing 不在列表里')
    expect(buildCardPayload({
      baseline: base,
      cards: [clean],
      targetUid: clean.uid,
      defaultRef: { provider: 'alpha', model: 'm1' },
    })!.defaultModel).toEqual({ provider: 'alpha', model: 'm1' })
  })

  it('目标卡校验失败时抛中文错误，缺卡也抛错', () => {
    const a = provider('alpha')
    const base = baseline([a])
    const cardA = savedCard(a)
    cardA.draft.baseUrl = 'alpha.example'
    expect(() => buildCardPayload({ baseline: base, cards: [cardA], targetUid: cardA.uid })).toThrow('API 地址不合法')
    cardA.draft.baseUrl = a.baseUrl
    cardA.draft.id = 'Alpha'
    expect(() => buildCardPayload({ baseline: base, cards: [cardA], targetUid: cardA.uid })).toThrow('API ID')
    expect(() => buildCardPayload({ baseline: base, cards: [], targetUid: 'p:none' })).toThrow('目标 API 卡片不存在')
  })

  it('待删除的已保存卡不再做字段校验（允许删掉填错的旧卡）', () => {
    const a = provider('alpha')
    const base = baseline([a])
    const cardA = savedCard(a)
    cardA.draft.baseUrl = 'broken'
    cardA.draft.removed = true
    expect(buildCardPayload({ baseline: base, cards: [cardA], targetUid: cardA.uid })!.providers).toEqual([])
  })
})

describe('保存成功合并：基线更新 + 只重写目标卡', () => {
  it('保留其他卡未保存草稿，目标卡标记清除', () => {
    const a = provider('alpha')
    const b = provider('beta')
    const base = baseline([a, b], { provider: 'alpha', model: 'm1' })
    const cardA = savedCard(a)
    const cardB = savedCard(b)
    cardA.draft.name = 'Alpha 2'
    cardB.draft.name = 'Beta local'
    const state = { baseline: base, cards: [cardA, cardB] }

    const serverA = provider('alpha', { name: 'Alpha 2' })
    const result = applySaveResponse(state, cardA.uid, {
      config: { providers: [serverA, b], defaultModel: { provider: 'alpha', model: 'm1' } },
      revision: 'rev-2',
    })

    expect(result.removed).toBe(false)
    expect(result.uidMap).toEqual({ [cardA.uid]: 'p:alpha' })
    expect(result.state.baseline.revision).toBe('rev-2')
    const keptB = result.state.cards.find((c) => c.uid === cardB.uid)!
    expect(keptB.draft.name).toBe('Beta local')
    expect(isCardDirtyInState(keptB, result.state.baseline)).toBe(true)
    const newA = result.state.cards.find((c) => c.uid === savedCardUid('alpha'))!
    expect(cardMarker(newA.draft, serverA)).toBeNull()
    expect(newA.draft.apiKey).toBeUndefined()
  })

  it('新卡保存后 uid 从 new:* 迁移到 p:<id>，密钥输入清空但保留 apiKeySet/mask', () => {
    const a = provider('alpha')
    const base = baseline([a])
    const n = newCard({
      id: 'gamma',
      name: 'Gamma',
      baseUrl: 'http://gamma.example/v1',
      models: [model('g1')],
      apiKey: 'sk-gamma',
    }, newCardUid(3))
    const state = { baseline: base, cards: [savedCard(a), n] }
    const serverGamma = provider('gamma', {
      name: 'Gamma',
      baseUrl: 'http://gamma.example/v1',
      models: [model('g1')],
      apiKeySet: true,
      apiKeyMask: '••••••••',
    })

    const result = applySaveResponse(state, n.uid, {
      config: { providers: [a, serverGamma], defaultModel: null },
      revision: 'rev-2',
    })
    expect(result.uidMap).toEqual({ [n.uid]: 'p:gamma' })
    expect(result.state.cards.map((c) => c.uid)).toEqual(['p:alpha', 'p:gamma'])
    const saved = result.state.cards[1]
    expect(saved.isNew).toBe(false)
    expect(saved.baselineId).toBe('gamma')
    expect(saved.draft.apiKey).toBeUndefined()
    expect(saved.draft.apiKeySet).toBe(true)
    expect(saved.draft.apiKeyMask).toBe('••••••••')
    expect(cardMarker(saved.draft, serverGamma)).toBeNull()
  })

  it('删除保存成功后整卡移除并返回空 uid 映射', () => {
    const a = provider('alpha')
    const b = provider('beta')
    const base = baseline([a, b], { provider: 'alpha', model: 'm1' })
    const cardA = savedCard(a)
    cardA.draft.removed = true
    const state = { baseline: base, cards: [cardA, savedCard(b)] }

    const result = applySaveResponse(state, cardA.uid, {
      config: { providers: [b], defaultModel: null },
      revision: 'rev-2',
    })
    expect(result.removed).toBe(true)
    expect(result.uidMap).toEqual({ [cardA.uid]: '' })
    expect(result.state.cards.map((c) => c.uid)).toEqual(['p:beta'])
  })

  it('改名保存后 uid/baselineId 跟随新 id', () => {
    const a = provider('alpha')
    const b = provider('beta')
    const base = baseline([a, b], { provider: 'alpha', model: 'm1' })
    const cardA = savedCard(a)
    cardA.draft.id = 'alpha-2'
    const state = { baseline: base, cards: [cardA] }
    const renamed = provider('alpha-2', { name: 'alpha' })

    const result = applySaveResponse(state, cardA.uid, {
      config: { providers: [renamed, b], defaultModel: { provider: 'alpha-2', model: 'm1' } },
      revision: 'rev-2',
    })
    expect(result.uidMap).toEqual({ 'p:alpha': 'p:alpha-2' })
    const saved = result.state.cards[0]
    expect(saved.uid).toBe('p:alpha-2')
    expect(saved.baselineId).toBe('alpha-2')
    expect(saved.draft.id).toBe('alpha-2')
    expect(cardMarker(saved.draft, renamed)).toBeNull()
  })
})

describe('5s 轮询合并', () => {
  const a = provider('alpha')
  const base = baseline([a], { provider: 'alpha', model: 'm1' })

  it('revision 未变 → noop', () => {
    const state = { baseline: base, cards: [savedCard(a)] }
    const result = mergePolledConfig(state, base.config, 'rev-1')
    expect(result.status).toBe('noop')
    expect(result.state).toBe(state)
  })

  it('无 dirty → refreshed，用服务端规范化结果整体替换且 uid 稳定', () => {
    const state = { baseline: base, cards: [savedCard(a)] }
    const serverA = provider('alpha', { name: 'Alpha remote' })
    const serverConfig: ApiConfig = { providers: [serverA], defaultModel: null }
    const result = mergePolledConfig(state, serverConfig, 'rev-2')
    expect(result.status).toBe('refreshed')
    expect(result.state.baseline.revision).toBe('rev-2')
    expect(result.state.cards.map((c) => c.uid)).toEqual(['p:alpha'])
    expect(result.state.cards[0].draft.name).toBe('Alpha remote')
  })

  it('有 dirty → conflict 且绝不覆盖草稿', () => {
    const cardA = savedCard(a)
    cardA.draft.name = 'Local edit'
    const state = { baseline: base, cards: [cardA] }
    const serverA = provider('alpha', { name: 'Remote edit' })
    const serverConfig: ApiConfig = { providers: [serverA], defaultModel: null }
    const result = mergePolledConfig(state, serverConfig, 'rev-2')
    expect(result.status).toBe('conflict')
    expect(result.state).toBe(state)
    expect(result.state.cards[0].draft.name).toBe('Local edit')
    expect(result.serverRevision).toBe('rev-2')
    expect(result.serverConfig).toEqual(serverConfig)
  })

  it('新增卡（无 baseline）也视为 dirty，轮询不会刷新掉', () => {
    const n = newCard({ id: 'gamma', baseUrl: 'http://gamma.example/v1' })
    const state = { baseline: base, cards: [savedCard(a), n] }
    const result = mergePolledConfig(state, { providers: [a], defaultModel: null }, 'rev-2')
    expect(result.status).toBe('conflict')
    expect(result.state.cards.map((c) => c.uid)).toEqual(['p:alpha', n.uid])
  })

  it('保存后同一 revision 轮询为 noop；放弃并刷新会丢弃 dirty 草稿', () => {
    const cardA = savedCard(a)
    cardA.draft.name = 'Local edit'
    const state = { baseline: base, cards: [cardA] }
    const serverA = provider('alpha', { name: 'Server' })
    const saved = applySaveResponse(state, cardA.uid, {
      config: { providers: [serverA], defaultModel: null },
      revision: 'rev-2',
    })
    expect(mergePolledConfig(saved.state, saved.state.baseline.config, 'rev-2').status).toBe('noop')

    const abandoned = replaceWithServer(state, { providers: [serverA], defaultModel: null }, 'rev-2')
    expect(abandoned.cards[0].draft.name).toBe('Server')
    expect(abandoned.baseline.revision).toBe('rev-2')
  })
})

describe('保存结果提示：平台保存与 Pi 同步分开判断', () => {
  const config: ApiConfig = { providers: [provider('alpha')], defaultModel: { provider: 'alpha', model: 'm1' } }

  it('pi.ok 为 true / 未返回 pi 时提示已同步', () => {
    expect(saveOutcome({ config, revision: 'rev-2', pi: { ok: true } })).toEqual({
      kind: 'success',
      message: '已保存并同步 Pi',
    })
    expect(saveOutcome({ config, revision: 'rev-2' }).kind).toBe('success')
  })

  it('pi.ok=false 时明确提示平台已保存、Pi 同步失败并由同步器重试', () => {
    const outcome = saveOutcome({
      config,
      revision: 'rev-2',
      pi: { ok: false, error: 'Pi 同步失败（C:\\pi）：磁盘只读' },
    })
    expect(outcome.kind).toBe('pi-failed')
    expect(outcome.message).toContain('已保存到平台')
    expect(outcome.message).toContain('Pi 同步失败')
    expect(outcome.message).toContain('5s 同步器会自动重试')
    expect(outcome.message).toContain('磁盘只读')
  })

  it('即使 pi 缺失，syncError 也不能被当成成功', () => {
    const outcome = saveOutcome({ config, revision: 'rev-2', syncError: '已保存，Pi 同步稍后自动重试：token 无效' })
    expect(outcome.kind).toBe('pi-failed')
    expect(outcome.message).toContain('token 无效')
  })
})

describe('保存前校验', () => {
  it('合法 draft 无错误', () => {
    expect(validateDraft(draft(), [])).toEqual([])
    const d = draft()
    expect(validateDraft(d, [card(d)], { provider: 'alpha', model: 'm1' })).toEqual([])
  })

  it('provider id 规则与唯一性', () => {
    expect(validateDraft({ ...draft('Alpha') }, []).join('\n')).toContain('API ID')
    expect(validateDraft({ ...draft('') }, []).join('\n')).toContain('API ID')
    expect(validateDraft(draft('alpha'), [card(draft('alpha'))]).join('\n')).toContain('provider ID 重复：alpha')
  })

  it('改名未保存的已保存卡同时占用基线 id 与新 id，不能被新卡复用', () => {
    const alpha = provider('alpha')
    const renamed = { ...savedCard(alpha), draft: { ...draftFromProvider(alpha), id: 'beta' } }
    // 它已保存的基线 id 仍在基线里，新卡不能复用。
    const freshAlpha = newCard({ ...draft('alpha') }, newCardUid(1))
    expect(validateDraft(freshAlpha.draft, [renamed, freshAlpha]).join('\n')).toContain('provider ID 重复：alpha')
    expect(validateDraft(freshAlpha.draft, [renamed, freshAlpha]).join('\n')).toContain('改名前已保存的 ID')
    // 它待保存的新 id 会被本次 PUT 写入，也不能复用。
    const freshBeta = newCard({ ...draft('beta') }, newCardUid(2))
    expect(validateDraft(freshBeta.draft, [renamed, freshBeta]).join('\n')).toContain('provider ID 重复：beta')

    // 撤销改名：alpha 仍由已保存卡自身占用；被放弃的 beta 立即释放。
    renamed.draft = { ...renamed.draft, id: 'alpha' }
    expect(validateDraft(freshAlpha.draft, [renamed, freshAlpha]).join('\n')).toContain('provider ID 重复：alpha')
    expect(validateDraft(freshBeta.draft, [renamed, freshBeta])).toEqual([])
  })

  it('保存删除后释放基线 provider id，新卡可以复用', () => {
    const alpha = provider('alpha')
    const beta = provider('beta')
    const base = baseline([alpha, beta], { provider: 'alpha', model: 'm1' })
    const removed = savedCard(alpha)
    removed.draft.removed = true
    const state = { baseline: base, cards: [removed, savedCard(beta)] }
    const saved = applySaveResponse(state, removed.uid, {
      config: { providers: [beta], defaultModel: null },
      revision: 'rev-2',
    })
    const freshAlpha = newCard({ ...draft('alpha') }, newCardUid(1))
    expect(validateDraft(freshAlpha.draft, [...saved.state.cards, freshAlpha])).toEqual([])
  })

  it('待删除的已保存卡只保留基线 id 占位，放弃的新 id 可立即复用', () => {
    const alpha = provider('alpha')
    const removed = { ...savedCard(alpha), draft: { ...draftFromProvider(alpha), id: 'beta', removed: true } }
    // beta 是待删除卡放弃的新 id，不在本次 PUT 里，可以复用。
    const freshBeta = newCard({ ...draft('beta') }, newCardUid(1))
    expect(validateDraft(freshBeta.draft, [removed, freshBeta])).toEqual([])
    // alpha 在删除保存前仍留在基线里，不能复用。
    const freshAlpha = newCard({ ...draft('alpha') }, newCardUid(2))
    expect(validateDraft(freshAlpha.draft, [removed, freshAlpha]).join('\n')).toContain('provider ID 重复：alpha')
  })

  it('地址必须是 http/https 合法 URL', () => {
    expect(validateDraft({ ...draft(), baseUrl: 'alpha.example' }, []).join('\n')).toContain('API 地址不合法')
    expect(validateDraft({ ...draft(), baseUrl: 'ftp://alpha.example/v1' }, []).join('\n')).toContain('只支持 http/https')
  })

  it('协议必须在 PI_APIS 内', () => {
    expect(validateDraft({ ...draft(), api: 'unknown-api' }, []).join('\n')).toContain('协议不支持')
  })

  it('模型 id 规则与同 provider 内唯一', () => {
    expect(validateDraft({ ...draft(), models: [model('m 1')] }, []).join('\n')).toContain('模型名不合法')
    expect(validateDraft({ ...draft(), models: [model('m1'), model('m1')] }, []).join('\n')).toContain('模型重复：m1')
  })

  it('token 数必须正整数，最大输入不能超过上下文窗口', () => {
    expect(validateDraft({ ...draft(), models: [model('m1', { contextWindow: 0 })] }, []).join('\n')).toContain('上下文窗口必须是正整数')
    expect(validateDraft({ ...draft(), models: [model('m1', { maxInput: 1.5 })] }, []).join('\n')).toContain('最大输入必须是正整数')
    expect(validateDraft({ ...draft(), models: [model('m1', { maxOutput: -1 })] }, []).join('\n')).toContain('最大输出必须是正整数')
    expect(validateDraft({ ...draft(), models: [model('m1', { maxInput: 129 * K })] }, []).join('\n')).toContain('最大输入不能大于上下文窗口')
  })

  it('输入类型至少包含 text', () => {
    expect(validateDraft({ ...draft(), models: [model('m1', { input: [] })] }, []).join('\n')).toContain('至少要包含 text 或 image')
    expect(validateDraft({ ...draft(), models: [model('m1', { input: ['image'] })] }, []).join('\n')).toContain('必须至少包含 text')
    expect(validateDraft({ ...draft(), models: [model('m1', { input: ['audio'] as never })] }, []).join('\n')).toContain('至少要包含 text 或 image')
  })

  it('推理档位非法 / 重复 / 为空 / 默认档位非法或不在档位内', () => {
    const reasoning = (patch: Partial<ModelRow>) => ({ ...draft(), models: [model('m1', { reasoning: true, ...patch })] })
    expect(validateDraft(reasoning({ reasoningEfforts: ['bogus'] }), []).join('\n')).toContain('推理档位不合法：bogus')
    expect(validateDraft(reasoning({ reasoningEfforts: ['low', 'low'] }), []).join('\n')).toContain('推理档位重复：low')
    expect(validateDraft(reasoning({ reasoningEfforts: [] }), []).join('\n')).toContain('至少需要一个推理档位')
    expect(validateDraft(reasoning({ defaultEffort: 'bogus' }), []).join('\n')).toContain('默认档位不合法：bogus')
    expect(validateDraft(reasoning({ reasoningEfforts: ['low'], defaultEffort: 'medium' }), []).join('\n')).toContain('默认档位 medium 不在可用推理档位里')
  })

  it('默认模型引用必须存在', () => {
    expect(validateDraft(draft(), [card(draft())], { provider: 'alpha', model: 'missing' }).join('\n')).toContain('默认模型 alpha/missing 不在列表里')
    expect(validateDraft(draft(), [card(draft())], { provider: 'missing', model: 'm1' }).join('\n')).toContain('默认模型 missing/m1 不在列表里')
  })
})

describe('保存失败分流：409 按后端 code 区分「刷新可重试」与「需手工修复」', () => {
  /** 模拟 ApiError：只带 message/status，code 由页面从响应体补挂。 */
  const apiErr = (message: string, status: number, extra: Record<string, unknown> = {}) =>
    Object.assign(new Error(message), { status }, extra)

  it('errorCode 只认字符串 code', () => {
    expect(errorCode(apiErr('x', 409, { code: 'models_revision_conflict' }))).toBe('models_revision_conflict')
    expect(errorCode(apiErr('x', 409))).toBeUndefined()
    expect(errorCode(apiErr('x', 409, { code: 409 }))).toBeUndefined()
    expect(errorCode('plain')).toBeUndefined()
  })

  it('models_revision_conflict：提示刷新后可重试，并带上服务端 revision', () => {
    const info = describeSaveError(apiErr('配置已被其他窗口或自动预置更新，请刷新后重试', 409, {
      code: 'models_revision_conflict',
      revision: 'rev-9',
    }))
    expect(info.kind).toBe('revision-conflict')
    expect(info.retryable).toBe(true)
    expect(info.status).toBe(409)
    expect(info.revision).toBe('rev-9')
    expect(info.text).toContain('刷新')
    expect(info.text).toContain('重试')
    expect(info.text).toContain('配置已被其他窗口或自动预置更新，请刷新后重试')
    expect(info.text).not.toContain('手工修复')
  })

  it('models_config_corrupt：提示必须手工修复、重试无效', () => {
    const info = describeSaveError(apiErr('模型配置文件已损坏（C:\\cfg\\models.json）：Unexpected token；请手工修复后重试', 409, {
      code: 'models_config_corrupt',
    }))
    expect(info.kind).toBe('config-corrupt')
    expect(info.retryable).toBe(false)
    expect(info.title).toContain('手工修复')
    expect(info.text).toContain('手工修复')
    expect(info.text).toContain('重试保存无效')
    expect(info.text).toContain('C:\\cfg\\models.json')
  })

  it('同状态码不同 code 必须走不同分支；无 code 的 409 兜底为冲突', () => {
    const conflict = describeSaveError(apiErr('m', 409, { code: 'models_revision_conflict' }))
    const corrupt = describeSaveError(apiErr('m', 409, { code: 'models_config_corrupt' }))
    expect(conflict.kind).not.toBe(corrupt.kind)
    expect(conflict.retryable).not.toBe(corrupt.retryable)

    const unknown = describeSaveError(apiErr('未知冲突', 409))
    expect(unknown.kind).toBe('conflict')
    expect(unknown.retryable).toBe(true)
  })

  it('400 校验失败、5xx 与网络错误分别给出可读说明', () => {
    const invalid = describeSaveError(apiErr('至少保留一个 API 卡片', 400))
    expect(invalid.kind).toBe('validation')
    expect(invalid.retryable).toBe(false)
    expect(invalid.text).toContain('至少保留一个 API 卡片')

    const server = describeSaveError(apiErr('模型配置保存失败', 500))
    expect(server.kind).toBe('server')
    expect(server.text).toContain('HTTP 500')

    const network = describeSaveError(new Error('Failed to fetch'))
    expect(network.kind).toBe('network')
    expect(network.text).toContain('Failed to fetch')
  })
})

describe('移除 API 锁定与删除后果', () => {
  it('只剩一张卡片时锁定并给出原因；两张及以上可移除', () => {
    const a = provider('alpha')
    expect(removeApiLockReason([])).toContain('至少要保留一个 API 卡片')
    expect(removeApiLockReason([savedCard(a)])).toContain('至少要保留一个 API 卡片')
    expect(removeApiLockReason([savedCard(a), newCard()])).toBeNull()
  })

  it('另一张卡已标记待删除时，最后一张可用的卡片也不能移除', () => {
    const a = provider('alpha')
    const b = provider('beta')
    const cardB = savedCard(b)
    cardB.draft.removed = true
    expect(removeApiLockReason([savedCard(a), cardB])).toContain('已有一张卡片标记待删除')
  })

  it('删除后果：模型数与是否默认（只认已保存基线）', () => {
    const a = provider('alpha', { models: [model('m1'), model('m2'), model('m3')] })
    const base = baseline([a], { provider: 'alpha', model: 'm2' })
    const cardA = savedCard(a)
    expect(removeApiImpact(cardA, base)).toEqual({ isDefault: true, modelCount: 3 })

    expect(removeApiImpact(cardA, baseline([a], { provider: 'alpha', model: 'gone' }))).toEqual({ isDefault: false, modelCount: 3 })
    expect(removeApiImpact(cardA, baseline([a], null))).toEqual({ isDefault: false, modelCount: 3 })

    const n = newCard({ id: 'gamma', models: [model('g1')] })
    expect(removeApiImpact(n, base)).toEqual({ isDefault: false, modelCount: 1 })
  })

  it('删除单行模型会清空默认模型时必须提示；删别的行不提示', () => {
    const a = provider('alpha', { models: [model('m1'), model('m2')] })
    const base = baseline([a], { provider: 'alpha', model: 'm1' })
    const cardA = savedCard(a)
    const def = defaultRefFor([cardA], base)
    expect(removingModelClearsDefault(cardA, def, 'm1')).toBe(true)
    expect(removingModelClearsDefault(cardA, def, 'm2')).toBe(false)
    expect(removingModelClearsDefault(cardA, def, '')).toBe(false)
    expect(removingModelClearsDefault(cardA, null, 'm1')).toBe(false)
  })
})

describe('卡片/默认模型/摘要辅助', () => {
  it('空配置得到空卡片；缺失 provider 的默认引用视为未设置', () => {
    const empty: ApiConfig = { providers: [], defaultModel: null }
    expect(cardsFromConfig(empty)).toEqual([])
    expect(defaultRefFor([], baseline([], { provider: 'gone', model: 'm1' }))).toBeNull()
  })

  it('默认模型跟随改名、删除与模型移除；指向缺失 provider 时为空', () => {
    const a = provider('alpha')
    const base = baseline([a], { provider: 'alpha', model: 'm1' })
    const cardA = savedCard(a)
    expect(defaultRefFor([cardA], base)).toEqual({ provider: 'alpha', model: 'm1' })

    cardA.draft.id = 'alpha-2'
    expect(defaultRefFor([cardA], base)).toEqual({ provider: 'alpha-2', model: 'm1' })

    cardA.draft.removed = true
    expect(defaultRefFor([cardA], base)).toBeNull()
    cardA.draft.removed = false
    cardA.draft.models = []
    expect(defaultRefFor([cardA], base)).toBeNull()
  })

  it('页头默认模型只认已保存基线，未保存的改名/删除不会触发未设置告警', () => {
    const a = provider('alpha')
    const config: ApiConfig = { providers: [a], defaultModel: { provider: 'alpha', model: 'm1' } }
    expect(persistedDefaultRef(config)).toEqual({ provider: 'alpha', model: 'm1' })

    // 草稿删除/改名不会改 config；页头判断不读取 cards，因此仍是已保存引用。
    const cardA = savedCard(a)
    cardA.draft.removed = true
    expect(persistedDefaultRef(config)).toEqual({ provider: 'alpha', model: 'm1' })
    cardA.draft.removed = false
    cardA.draft.id = 'beta'
    expect(persistedDefaultRef(config)).toEqual({ provider: 'alpha', model: 'm1' })

    // 只有基线本身没设置或引用已缺失，才算 Pi 启动前未设置。
    expect(persistedDefaultRef({ providers: [a], defaultModel: null })).toBeNull()
    expect(persistedDefaultRef({ providers: [a], defaultModel: { provider: 'alpha', model: 'gone' } })).toBeNull()
    expect(persistedDefaultRef({ providers: [], defaultModel: { provider: 'alpha', model: 'm1' } })).toBeNull()
  })


  it('卡片摘要：模型数/协议/密钥状态/是否默认', () => {
    const a = provider('alpha', { apiKeySet: true, apiKeyMask: '••••' })
    expect(cardSummary(draftFromProvider(a), { provider: 'alpha', model: 'm1' })).toEqual({
      modelCount: 1,
      api: 'openai-completions',
      keyState: '已配置',
      isDefault: true,
    })
    expect(cardSummary(draftFromProvider(a), { provider: 'alpha', model: 'm2' }).isDefault).toBe(false)
    expect(cardSummary({ ...draftFromProvider(a), apiKey: 'sk-new' }).keyState).toBe('已配置')
    expect(cardSummary({ ...draftFromProvider(a), clearKey: true }).keyState).toBe('待清除')
    expect(cardSummary(createProviderDraft()).keyState).toBe('未配置')
  })

  it('uid 稳定且新增 uid 递增；新建模型行带稳定 rowKey 但不进 payload', () => {
    const a = provider('alpha')
    const cards = cardsFromConfig({ providers: [a, provider('beta')], defaultModel: null })
    expect(cards.map((c) => c.uid)).toEqual(['p:alpha', 'p:beta'])
    expect(nextCardUid([...cards, newCard({}, 'new:3')])).toBe('new:4')

    const n = newCard({ id: 'gamma', baseUrl: 'http://gamma.example/v1', models: [createModelRow({ id: 'g1' })] }, 'new:1')
    const base: PersistedState = { config: { providers: [], defaultModel: null }, revision: 'empty' }
    const payload = buildCardPayload({ baseline: base, cards: [n], targetUid: n.uid })!
    expect(payload.providers[0].models[0]).not.toHaveProperty('rowKey')
  })

  it('未保存变更判定覆盖新增/待删除，保存目标后仅剩其他卡 dirty', () => {
    const a = provider('alpha')
    const b = provider('beta')
    const base = baseline([a, b])
    const cardA = savedCard(a)
    const cardB = savedCard(b)
    const clean = { baseline: base, cards: [cardA, cardB] }
    expect(hasUnsavedChanges(clean)).toBe(false)
    expect(hasUnsavedChanges({ baseline: base, cards: [cardA, newCard()] })).toBe(true)
    cardA.draft.removed = true
    expect(hasUnsavedChanges(clean)).toBe(true)
    cardA.draft.removed = false
    cardA.draft.name = 'changed'
    expect(hasUnsavedChanges(clean)).toBe(true)
    const after = applySaveResponse(clean, cardA.uid, {
      config: { providers: [provider('alpha', { name: 'changed' }), b], defaultModel: null },
      revision: 'rev-2',
    })
    expect(hasUnsavedChanges(after.state)).toBe(false)
  })
})
