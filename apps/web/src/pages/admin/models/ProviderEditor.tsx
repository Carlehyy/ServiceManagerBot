import { supportsImages } from '../../../../../smbot/src/model-config/parameters'
import { useState, useId, type ComponentProps } from 'react'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible'
import { Plus, X, ChevronDown } from 'lucide-react'
import { ProviderLogo } from './ProviderIdentity'
import { presetOf } from './providerStatus'
import { api, ApiError } from '@/lib/api'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogTitle, DialogDescription, DialogHeader, DialogFooter } from '@/components/ui/dialog'
import { Field, FieldLabel, FieldGroup, FieldDescription, FieldError } from '@/components/ui/field'
import { RequiredMark } from '@/components/required-mark'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/spinner'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  categories,
  DEFAULT_CONTEXT,
  DEFAULT_OUTPUT,
  budgetError,
  thinkingError,
  model,
  protocols,
  reasoning,
  slotNames,
  switches,
  type Draft,
  type Change,
  type Model,
  type PublicProvider,
} from './catalog'

function Entry({
  label,
  onValue,
  hint,
  error,
  ...props
}: ComponentProps<typeof Input> & { label: string; onValue: (v: string) => void; hint?: string; error?: string }) {
  const id = useId()
  return (
    <Field className="min-w-0" data-invalid={!!error}>
      <FieldLabel htmlFor={props.id ?? id}>
        {label}
        {props.required && <RequiredMark />}
      </FieldLabel>
      <Input
        {...props}
        id={props.id ?? id}
        aria-invalid={!!error}
        aria-describedby={error ? id + '-error' : undefined}
        onChange={(e) => onValue(e.target.value)}
      />
      {error && <FieldError id={id + '-error'}>{error}</FieldError>}
      {hint && <FieldDescription>{hint}</FieldDescription>}
    </Field>
  )
}
function Choice<T extends string>({
  label,
  value,
  options,
  select,
  fieldId,
  error,
}: {
  fieldId?: string
  error?: string
  label: string
  value: T
  options: Partial<Record<T, string>>
  select: (v: T) => void
}) {
  const generatedId = useId()
  const id = fieldId ?? generatedId
  return (
    <Field className="min-w-0" data-invalid={!!error}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select value={value} onValueChange={(v) => select(v as T)}>
        <SelectTrigger id={id} className="w-full" aria-invalid={!!error} aria-describedby={error ? id + '-error' : undefined}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {Object.keys(options).map((k) => (
            <SelectItem key={k} value={k}>
              {options[k as T]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {error && <FieldError id={id + '-error'}>{error}</FieldError>}
    </Field>
  )
}
function Secret({
  label,
  stored,
  value,
  set,
}: {
  label: string
  stored?: boolean
  value?: string
  set: (v?: string) => void
}) {
  return (
    <div className="flex items-end gap-2">
      <Entry
        type="password"
        label={label}
        autoComplete="new-password"
        maxLength={4096}
        value={value ?? ''}
        placeholder={stored ? (value === '' ? '保存时将清除' : '已保存，留空保留') : '未填写'}
        onValue={(v) => set(v || undefined)}
      />
      {stored && (
        <Button type="button" variant="outline" onClick={() => set(value === '' ? undefined : '')}>
          {value === '' ? '撤销清除' : '清除'}
        </Button>
      )}
    </div>
  )
}
export function ProviderEditor({
  initial,
  existing,
  revision,
  save,
  close,
}: {
  initial: Draft
  existing?: PublicProvider
  revision: number
  save: (change: Change) => Promise<void>
  close: () => void
}) {
  const [p, set] = useState(initial)
  const [apiKey, setKey] = useState<string>()
  const [engineId, setEngineId] = useState<string>()
  const [error, setError] = useState('')
  const [notice, notify] = useState('')
  const [busy, setBusy] = useState('')
  const [discovered, setList] = useState<string[]>([])
  const { kind, models } = p
  const pool = kind === 'chat' || kind === 'embedding'
  const canTest =
    pool && (p.protocol === 'openai' || p.protocol === 'ollama' || (kind === 'chat' && p.protocol === 'anthropic'))
  function reset() {
    setError('')
    notify('')
  }
  function patch(changes: Partial<Draft>) {
    reset()
    if ('endpoint' in changes || 'protocol' in changes) setList([])
    set({ ...p, ...changes })
  }
  function update(index: number, changes: Partial<Model>) {
    patch({ models: models.map((m, i) => (i === index ? { ...m, ...changes } : m)) })
  }
  function focusInvalid(m: Model, index: number) {
    if (m.slot !== 'chat') return false
    const field = budgetError(m) ? 'model-budget-' : thinkingError(p, m) ? 'model-thinking-' : undefined
    if (!field) return false
    document.getElementById(field + index)?.focus()
    return true
  }
  async function probe(index?: number) {
    reset()
    if (index !== undefined && focusInvalid(models[index], index)) return
    const target = index === undefined ? undefined : models[index]
    const action = index === undefined ? 'list' : 'test'
    setBusy(index === undefined ? 'list' : 'test' + index)
    try {
      const result = await api<{ models?: string[]; ok?: boolean; message: string }>('POST', '/api/models/probe', {
        action,
        kind,
        apiKey,
        revision,
        id: p.id,
        endpoint: p.endpoint,
        protocol: p.protocol,
        apiMode: target?.apiMode,
        model: target?.name,
        reasoning: target?.reasoning,
        contextWindow: target?.contextWindow,
        maxTokens: target?.maxTokens,
      })
      if (result.models) {
        setList(result.models)
        notify('获取到 ' + result.models.length + ' 个模型')
      } else if (result.ok) notify(models[index!].name + ' · ' + result.message)
      else setError(result.message)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : '连接失败，请稍后重试')
    } finally {
      setBusy('')
    }
  }
  async function submit() {
    if (busy) return
    reset()
    if (!models.length) return setError('请至少选择一种能力')
    if (pool && new Set(models.map((m) => m.name.trim())).size !== models.length)
      return setError('模型 ID 重复，请修改后保存')
    if (models.some(focusInvalid)) return
    setBusy('save')
    try {
      await save({ action: 'save', revision, provider: { ...p, presetName: presetOf(initial)?.name }, apiKey, engineId })
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy('')
    }
  }
  const multi = kind === 'generation' || kind === 'voice' ? switches[kind] : null
  const searchId = kind === 'search' ? models[0].name : ''
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close()
      }}
    >
      <DialogContent
        className="flex flex-col overflow-hidden sm:max-w-xl"
        returnFocusTo={() => document.querySelector('[role=tab][aria-selected=true]')}
      >
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2">
            <ProviderLogo provider={initial} />
            <span className="truncate">
              {initial.id ? '编辑' : initial.name ? '配置' : '添加'}
              {initial.name || categories[kind].label}
            </span>
          </DialogTitle>
          <DialogDescription>仅保存到当前账号。密钥加密存储，保存后不再显示。</DialogDescription>
        </DialogHeader>
        <form
          id="model-form"
          className="-mx-1 min-h-0 overflow-y-auto overscroll-contain px-1 py-1"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <fieldset disabled={!!busy} className="min-w-0">
            <FieldGroup className="gap-4">
              <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <Entry required label="服务名称" maxLength={64} value={p.name} onValue={(name) => patch({ name })} />
                {pool ? (
                  <Choice
                    label="接口协议"
                    options={
                      kind === 'chat'
                        ? protocols
                        : { openai: protocols.openai, ollama: protocols.ollama, native: protocols.native }
                    }
                    value={p.protocol}
                    select={(protocol) =>
                      patch({ protocol, models: models.map((m) => ({ ...m, apiMode: undefined })) })
                    }
                  />
                ) : (
                  <Choice
                    label="接口协议"
                    options={{ native: protocols.native, openai: protocols.openai }}
                    value={p.protocol}
                    select={(protocol) =>
                      patch({ protocol, models: models.map((m) => ({ ...m, apiMode: undefined })) })
                    }
                  />
                )}
              </div>
              {p.region && (
                <Choice
                  label="服务区域"
                  value={p.region}
                  options={{ cn: '中国大陆', intl: '国际' }}
                  select={(region) =>
                    patch({
                      region,
                      endpoint: region === 'cn' ? 'https://api.moonshot.cn/v1' : 'https://api.moonshot.ai/v1',
                    })
                  }
                />
              )}
              <Entry
                label={pool ? '接口地址（Base URL）' : '接口地址'}
                type="url"
                required
                placeholder="https://example.com/v1"
                maxLength={1024}
                value={p.endpoint}
                onValue={(endpoint) => patch({ endpoint })}
                hint={pool ? '填写基础地址，不含具体请求路径。' : '请勿在地址中填写密钥或查询参数。'}
              />
              <Secret
                label={
                  kind === 'voice' && p.endpoint.endsWith('.tencentcloudapi.com')
                    ? '腾讯云凭据（SecretId:SecretKey）'
                    : 'API Key'
                }
                stored={existing?.hasKey}
                value={apiKey}
                set={(v) => {
                  reset()
                  setList([])
                  setKey(v)
                }}
              />
              {kind === 'search' && (searchId === 'google' || searchId === 'custom') && (
                <Secret
                  label="搜索引擎 ID（CSE ID）"
                  stored={existing?.hasEngineId}
                  value={engineId}
                  set={setEngineId}
                />
              )}
              {kind === 'voice' && (
                <Entry
                  label="应用 ID"
                  value={p.appId ?? ''}
                  maxLength={128}
                  onValue={(v) => patch({ appId: v || undefined })}
                />
              )}
              {multi && (
                <div className="flex flex-wrap gap-4">
                  {multi.map((slot) => {
                    const checked = models.some((m) => m.slot === slot)
                    return (
                      <FieldLabel key={slot}>
                        <Switch
                          checked={checked}
                          onCheckedChange={(on) =>
                            patch({ models: on ? [...models, model(slot)] : models.filter((m) => m.slot !== slot) })
                          }
                        />
                        {slotNames[slot]}
                      </FieldLabel>
                    )
                  })}
                </div>
              )}
              {kind !== 'search' &&
                models.map((m, i) => (
                  <div className="flex min-w-0 flex-col gap-2" key={m.slot + i}>
                    <div className="flex items-end gap-2">
                      <Entry
                        label={(multi ? slotNames[m.slot] : '') + '模型 ID'}
                        required
                        maxLength={160}
                        value={m.name}
                        placeholder="填写服务商提供的模型标识"
                        onValue={(name) => update(i, { name })}
                      />
                      {canTest && (
                        <Button type="button" variant="outline" disabled={!m.name.trim()} onClick={() => probe(i)}>
                          {busy === 'test' + i && <Spinner data-icon="inline-start" />}测试
                        </Button>
                      )}
                      {pool && models.length > 1 && (
                        <Button
                          type="button"
                          size="icon"
                          aria-label="移除模型"
                          variant="ghost"
                          onClick={() => patch({ models: models.filter((_, n) => n !== i) })}
                        >
                          <X />
                        </Button>
                      )}
                    </div>
                    {kind === 'chat' && (
                      <div className="grid min-w-0 gap-3 sm:grid-cols-3">
                        <Entry
                          label="上下文窗口（Token）"
                          type="number"
                          min={1}
                          max={100000000}
                          placeholder={'默认 ' + DEFAULT_CONTEXT}
                          value={m.contextWindow ?? ''}
                          onValue={(v) => update(i, { contextWindow: v ? Number(v) : undefined })}
                        />
                        <Entry
                          id={'model-budget-' + i}
                          label="最大输出（Token）"
                          type="number"
                          min={1}
                          max={100000000}
                          placeholder={'默认 ' + DEFAULT_OUTPUT}
                          value={m.maxTokens ?? ''}
                          onValue={(v) => update(i, { maxTokens: v ? Number(v) : undefined })}
                          error={budgetError(m)}
                        />
                        <Choice
                          label="思考深度"
                          fieldId={'model-thinking-' + i}
                          error={thinkingError(p, m)}
                          value={m.reasoning ?? 'auto'}
                          options={reasoning}
                          select={(v) => update(i, { reasoning: v })}
                        />
                      </div>
                    )}
                    {pool && (
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <FieldLabel>
                          <Switch checked={m.enabled !== false} onCheckedChange={(enabled) => update(i, { enabled })} />
                          启用模型
                        </FieldLabel>
                        <Collapsible className="contents">
                          <CollapsibleTrigger asChild>
                            <Button type="button" size="sm" variant="ghost">
                              高级设置
                              <ChevronDown data-icon="inline-end" />
                            </Button>
                          </CollapsibleTrigger>
                          <CollapsibleContent className="grid w-full min-w-0 gap-3 sm:grid-cols-2">
                            <Entry
                              label="显示名称"
                              maxLength={64}
                              value={m.alias ?? ''}
                              onValue={(alias) => update(i, { alias: alias || undefined })}
                            />
                            {kind === 'chat' && (
                              <>
                                {p.protocol === 'openai' && (
                                  <Choice
                                    label="请求接口"
                                    options={{ chat: 'Chat Completions', responses: 'Responses' }}
                                    value={m.apiMode ?? 'chat'}
                                    select={(apiMode) => update(i, { apiMode })}
                                  />
                                )}
                                <FieldLabel>
                                  <Switch checked={supportsImages(m)} onCheckedChange={(images) => update(i, { images })} />
                                  支持图片输入
                                </FieldLabel>
                              </>
                            )}
                          </CollapsibleContent>
                        </Collapsible>
                      </div>
                    )}
                    {kind === 'embedding' && (
                      <Entry
                        label="向量维度"
                        type="number"
                        min={1}
                        max={65536}
                        placeholder="使用模型默认值"
                        value={m.dimensions ?? ''}
                        onValue={(v) => update(i, { dimensions: v ? Number(v) : undefined })}
                      />
                    )}
                    {m.slot === 'tts' && (
                      <Entry
                        label="音色 ID"
                        maxLength={128}
                        value={m.voice ?? ''}
                        onValue={(voice) => update(i, { voice: voice || undefined })}
                      />
                    )}
                  </div>
                ))}
              {pool && (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      disabled={models.length >= 32}
                      onClick={() => patch({ models: [...models, model(kind)] })}
                    >
                      <Plus data-icon="inline-start" />
                      添加模型
                    </Button>
                    {canTest && p.protocol !== 'anthropic' && (
                      <Button type="button" variant="outline" onClick={() => probe()}>
                        {busy === 'list' && <Spinner data-icon="inline-start" />}获取模型列表
                      </Button>
                    )}
                  </div>
                  {canTest && (
                    <p className="text-xs text-muted-foreground">
                      仅支持公网 IPv4 的 HTTPS 默认端口。{kind === 'chat' ? '本地地址仅可登记。对话测试使用流式请求，可能产生费用。' : '测试会发送简短请求，可能产生费用。'}
                    </p>
                  )}
                  {discovered.length > 0 && (
                    <Select
                      value=""
                      onValueChange={(name) => {
                        const empty = models.findIndex((m) => !m.name.trim())
                        if (empty !== -1) update(empty, { name })
                        else patch({ models: [...models, model(kind, name)] })
                      }}
                    >
                      <SelectTrigger className="w-full" aria-label="选择模型">
                        <SelectValue placeholder="选择获取到的模型" />
                      </SelectTrigger>
                      <SelectContent>
                        {discovered.map((id) => (
                          <SelectItem
                            key={id}
                            value={id}
                            disabled={
                              models.some((m) => m.name === id) ||
                              (models.length >= 32 && models.every((m) => m.name.trim()))
                            }
                          >
                            {id}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>
              )}
              {kind === 'decision' && (
                <Field>
                  <FieldLabel>决策范围</FieldLabel>
                  <div className="flex flex-wrap gap-4">
                    {(['skills', 'tools', 'team'] as const).map((key) => {
                      const scope = p.scope ?? { skills: true, tools: false, team: true }
                      return (
                        <FieldLabel key={key}>
                          <Switch
                            checked={scope[key]}
                            onCheckedChange={(v) => patch({ scope: { ...scope, [key]: v } })}
                          />
                          {{ skills: '技能', tools: '工具', team: '团队' }[key]}
                        </FieldLabel>
                      )
                    })}
                  </div>
                </Field>
              )}
              {kind === 'decision' && (
                <div className="grid gap-3 sm:grid-cols-2">
                  <Entry
                    label="决策阈值"
                    required
                    type="number"
                    min={0.05}
                    max={0.95}
                    step={0.01}
                    value={p.threshold ?? ''}
                    onValue={(v) => patch({ threshold: v ? Number(v) : undefined })}
                  />
                  <Entry
                    label="最少工具数"
                    required
                    type="number"
                    min={1}
                    max={100}
                    value={p.minTools ?? ''}
                    onValue={(v) => patch({ minTools: v ? Number(v) : undefined })}
                  />
                </div>
              )}
              <FieldLabel>
                <Switch checked={p.enabled} onCheckedChange={(enabled) => patch({ enabled })} />
                启用此服务
              </FieldLabel>
            </FieldGroup>
          </fieldset>
        </form>
        {error && <FieldError>{error}</FieldError>}
        {notice && (
          <p role="status" className="break-all text-sm">
            {notice}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={!!busy} onClick={close}>
            取消
          </Button>
          <Button type="submit" form="model-form" disabled={!!busy}>
            {busy === 'save' && <Spinner data-icon="inline-start" />}保存
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
