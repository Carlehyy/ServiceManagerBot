import { useId, useState, type ReactNode } from 'react'
import { requestId } from '@/lib/request-id'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible'
import { ChevronDown } from 'lucide-react'
import { Switch } from '@/components/ui/switch'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Field, FieldLabel, FieldDescription } from '@/components/ui/field'
import { Dialog, DialogFooter, DialogTitle, DialogHeader, DialogDescription } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { Frame, FramePanel } from '@/components/reui/frame'
import { Choice, type Source, type Settings, type Article } from './NewsControls'

function Text({
  name,
  value,
  update,
  description,
  multi = false,
  secret = false,
  required = false,
  bounds,
}: {
  name: string
  value: string | number
  update: (v: string) => void
  description?: string
  multi?: boolean
  secret?: boolean
  required?: boolean
  bounds?: [number, number]
}) {
  const id = useId()
  const props = {
    id,
    required,
    autoComplete: secret ? 'new-password' : 'off',
    value,
    onChange: (e: { target: { value: string } }) => update(e.target.value),
  }
  return (
    <Field>
      <FieldLabel htmlFor={id}>
        {name}
        {required && <RequiredMark />}
      </FieldLabel>
      {multi ? (
        <Textarea rows={4} {...props} />
      ) : (
        <Input type={secret ? 'password' : bounds ? 'number' : 'text'} min={bounds?.[0]} max={bounds?.[1]} {...props} />
      )}
      {description && <FieldDescription>{description}</FieldDescription>}
    </Field>
  )
}
function Secret({
  name,
  item,
  update,
}: {
  name: string
  item: { key?: string; hasKey?: boolean }
  update: (key: string | undefined) => void
}) {
  return (
    <div className="flex items-end gap-2">
      <Text
        name={
          name +
          (item.hasKey ? (item.key === undefined ? '（已配置）' : item.key === '' ? '（将清除）' : '（将替换）') : '')
        }
        value={item.key ?? ''}
        secret
        update={(v) => update(v || undefined)}
      />
      {item.hasKey && (
        <Button type="button" variant="outline" onClick={() => update(item.key === '' ? undefined : '')}>
          {item.key === '' ? '保留' : '清除'}
        </Button>
      )}
    </div>
  )
}
function Option({
  label,
  value,
  options,
  change,
}: {
  label: string
  value: string
  options: [string, string][]
  change: (v: string) => void
}) {
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <Choice {...{ label, value, options, change }} />
    </Field>
  )
}
function Toggle({ label, checked, change }: { label: string; checked: boolean; change: (v: boolean) => void }) {
  const id = useId()
  return (
    <div className="flex items-center gap-2">
      <Switch id={id} checked={checked} onCheckedChange={change} />
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
    </div>
  )
}
type Save = { pending: boolean; save: (s: Settings) => Promise<boolean>; settings: Settings }
const choices: [string, string][] = [
  ['glm-5.3-flash', 'glm-5.3-flash'],
  ['glm-5.4', 'glm-5.4'],
]
function Advanced({ children }: { children: ReactNode }) {
  return (
    <Collapsible className="flex flex-col gap-3">
      <CollapsibleTrigger asChild>
        <Button type="button" variant="outline" size="sm" className="self-start">
          高级设置
          <ChevronDown data-icon="inline-end" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-4">{children}</CollapsibleContent>
    </Collapsible>
  )
}
export function Models({ settings, pending, save, probe }: { probe: () => void } & Save) {
  const [s, set] = useState(settings)
  const patch = (p: Partial<Settings>) => set({ ...s, ...p })
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault()
        void save(s)
      }}
    >
      <Frame>
        <FramePanel className="flex flex-col gap-4">
          <Secret name="模型密钥" item={s} update={(key) => patch({ key })} />
          <Text name="团队关注范围" required multi value={s.focus} update={(focus) => patch({ focus })} />
          <p className="text-sm text-muted-foreground">
            {s.endpoint.includes('/coding/') ? 'Coding Plan' : '标准 API'} · {s.model} 初筛
            {s.review ? ' · ' + s.review + ' 复核' : ''} · 精选 {s.threshold} 分 · 每日最多 {s.daily} 次
          </p>
          <Toggle label="自动采集" checked={s.enabled} change={(enabled) => patch({ enabled })} />
          <p className="text-xs text-muted-foreground">
            已选 {s.sources.filter((source) => source.enabled).length}{' '}
            个信源。启用后会定时调用模型并自动发布符合条件的内容。
          </p>
          <Advanced>
            <Option
              label="智谱服务"
              value={s.endpoint}
              change={(endpoint) => patch({ endpoint })}
              options={[
                ['https://open.bigmodel.cn/api/coding/paas/v4', 'Coding Plan · /api/coding/paas/v4'],
                ['https://open.bigmodel.cn/api/paas/v4', '标准 API · /api/paas/v4'],
              ]}
            />
            <div className="grid gap-4 sm:grid-cols-2">
              <Option label="日常处理" value={s.model} options={choices} change={(model) => patch({ model })} />
              <Option
                label="复核模型"
                value={s.review}
                options={[...choices, ['', '不复核']]}
                change={(review) => patch({ review })}
              />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Text
                name="精选门槛"
                bounds={[0, 100]}
                value={s.threshold}
                update={(v) => patch({ threshold: Number(v) })}
              />
              <Text
                name="每日调用上限"
                bounds={[1, 10000]}
                value={s.daily}
                update={(v) => patch({ daily: Number(v) })}
              />
            </div>
            <Toggle
              label="社区回退到旧版 AI Hot"
              checked={s.legacy}
              change={(legacy) => patch({ legacy, enabled: legacy ? false : s.enabled })}
            />
          </Advanced>
        </FramePanel>
      </Frame>
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          onClick={probe}
          disabled={pending || JSON.stringify(s) !== JSON.stringify(settings) || !settings.hasKey}
        >
          测试模型
        </Button>
        <Button type="submit" disabled={pending}>
          {pending && <Spinner data-icon="inline-start" />}保存
        </Button>
      </div>
    </form>
  )
}

function Editor({
  title,
  description,
  children,
  close,
  pending,
  submit,
}: {
  title: string
  description: string
  children: ReactNode
  close: () => void
  pending: boolean
  submit: () => void
}) {
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !pending) close()
      }}
    >
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          <div className="flex min-h-0 flex-col gap-4 overflow-y-auto overscroll-contain p-1">{children}</div>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={close}>
              取消
            </Button>
            <Button type="submit" disabled={pending}>
              {pending && <Spinner data-icon="inline-start" />}保存
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
export function SourceEditor({
  settings,
  pending,
  initial,
  save,
  close,
}: Save & { initial: Source | null; close: () => void }) {
  const [s, set] = useState<Source>(
    () =>
      initial ?? {
        id: requestId(),
        name: '',
        owner: '',
        url: '',
        mode: 'report',
        format: 'rss',
        mapping: '',
        internal: false,
        interval: 60,
        limit: 10,
        enabled: false,
      },
  )
  const patch = (p: Partial<Source>) => set({ ...s, ...p })
  async function submit() {
    const source = { ...s, owner: s.owner.trim() || s.name }
    if (
      await save({
        ...settings,
        sources: initial ? settings.sources.map((x) => (x.id === s.id ? source : x)) : [...settings.sources, source],
      })
    )
      close()
  }
  return (
    <Editor
      title={initial ? '编辑信源' : '添加信源'}
      description="只接入全员可读的内容。保存后可以先试抓，再启用自动采集。"
      {...{ close, pending, submit }}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Text name="信源名称" required value={s.name} update={(name) => patch({ name })} />

        <Option
          label="格式"
          value={s.format}
          options={[
            ['rss', 'RSS / Atom'],
            ['json', 'JSON'],
          ]}
          change={(v) => patch({ format: v as Source['format'], mapping: '' })}
        />
      </div>
      <Text name="订阅或接口地址" required value={s.url} update={(url) => patch({ url })} />
      {s.format === 'json' && (
        <Text
          multi
          name="字段映射"
          value={s.mapping}
          update={(mapping) => patch({ mapping })}
          description={
            '示例 {"items":"data.rows","publishedAt":"time","content":"html"}，默认读取 items、id、title、url、publishedAt、content、image、audio、video 和 withdrawn'
          }
        />
      )}
      <Toggle label="内网信源" checked={s.internal} change={(internal) => patch({ internal })} />
      <Toggle label="参与自动采集" checked={s.enabled} change={(enabled) => patch({ enabled })} />
      <Advanced>
        <Text
          name="发布主体"
          value={s.owner}
          update={(owner) => patch({ owner })}
          description="同一机构填写相同名称，留空沿用信源名"
        />
        <Option
          label="用途"
          value={s.mode}
          options={[
            ['report', '正式报道'],
            ['signal', '仅计热度'],
          ]}
          change={(v) => patch({ mode: v as Source['mode'] })}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <Text
            name="更新间隔（分钟）"
            bounds={[5, 1440]}
            value={s.interval}
            update={(v) => patch({ interval: Number(v) })}
          />
          <Text name="每次处理上限" bounds={[1, 100]} value={s.limit} update={(v) => patch({ limit: Number(v) })} />
        </div>
        {!s.internal && !s.mediaAuth && !s.key && !s.hasKey && s.mode === 'report' && (
          <Toggle
            label="自动补采公开原文"
            checked={s.fetchArticle ?? s.format === 'rss'}
            change={(fetchArticle) => patch({ fetchArticle })}
          />
        )}
        <Secret name="访问令牌（Bearer）" item={s} update={(key) => patch({ key })} />
        <Toggle label="同源媒体使用信源令牌" checked={!!s.mediaAuth} change={(mediaAuth) => patch({ mediaAuth })} />
      </Advanced>
    </Editor>
  )
}
export function ArticleEditor({
  article,
  pending,
  close,
  submit,
  articles,
}: {
  article: Article
  pending: boolean
  close: () => void
  submit: (v: object) => void
  articles: Article[]
}) {
  const [action, choose] = useState('publish')
  const [title, setTitle] = useState(article.title)
  const [summary, setSummary] = useState(article.summary)
  const [value, setValue] = useState(article.status === '已发布' ? article.reason : '')
  const [target, setTarget] = useState('')
  const options: [string, string][] = [
    ['publish', '编辑并发布'],
    ['withdraw', '撤回'],
    ['retry', '重新分析'],
    ['split', '拆为独立事件'],
    ['merge', '并入其他事件'],
  ]
  if (article.canEnrich) options.push(['enrich', '补采原文（不调用模型）'])
  if (article.status === '已发布') options.push(['feature', article.featured ? '取消精选' : '设为精选'])
  return (
    <Editor
      title="管理报道"
      description={article.original}
      close={close}
      pending={pending}
      submit={() =>
        submit({
          action,
          id: article.id,
          revision: article.revision,
          title,
          summary,
          ...(action === 'publish' ? { teamValue: value } : {}),
          ...(target ? { target } : {}),
        })
      }
    >
      <Option label="操作" options={options} value={action} change={choose} />
      {action === 'publish' && (
        <>
          <Text name="标题" required value={title} update={setTitle} />
          <Text name="摘要" required multi value={summary} update={setSummary} />
          <Text
            name="团队价值"
            multi
            value={value}
            update={setValue}
            description="说明适用场景和建议动作，最多 300 字。"
          />
        </>
      )}
      {action === 'merge' && (
        <Option
          label="目标报道"
          value={target}
          change={setTarget}
          options={[
            ['', '选择目标报道'],
            ...articles
              .filter((a) => a.status === '已发布' && a.event !== article.event)
              .map((a): [string, string] => [a.id, a.title]),
          ]}
        />
      )}
    </Editor>
  )
}
