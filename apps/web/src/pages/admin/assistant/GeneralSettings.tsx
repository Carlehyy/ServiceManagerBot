import { ArrowUpRight, ChevronDown, Info } from 'lucide-react'
import { toast } from 'sonner'
import { AssistantCat } from '@/components/assistant-cat'
import { DEFAULT_ASSISTANT_NAME } from '@/components/assistant-launcher'
import type { Space } from '@/components/personal-assistant'
import { Badge } from '@/components/reui/badge'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { PreferenceRow, type PreferencesProps } from './Preferences'
import { invalidAssistantName } from './settings'

function ModelDetails() {
  return <CardContent>
    <Collapsible className="flex flex-col items-start gap-2">
      <CollapsibleTrigger asChild>
        <Button type="button" size="sm" variant="ghost" className="group">
          <Info data-icon="inline-start" />模型会收到哪些内容？
          <ChevronDown data-icon="inline-end" className="group-aria-expanded:rotate-180" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2">
        <FieldDescription>对话模型按需接收当前问题、历史上下文、适用的记忆和技能、所选附件和工具结果。切换时，备用模型也会收到继续处理所需的内容。</FieldDescription>
        <FieldDescription>图片与选中的扫描页随消息发送。看图追问可再次发送原图，输入框上方可取消。仅预览的附件只发送文件名。</FieldDescription>
        <FieldDescription>私聊概括、拟回复和技能提炼会将各自需要的消息或稿件发给主模型。</FieldDescription>
      </CollapsibleContent>
    </Collapsible>
  </CardContent>
}

type GeneralProps = PreferencesProps & {
  folders?: boolean
  models: Space['models']
  readOnly: boolean
  onConfigure: () => void
}

export function GeneralSettings({ settings, setSettings, busy, models, readOnly, onConfigure, folders }: GeneralProps) {
  const { assistantName, model, fallback } = settings
  const invalid = invalidAssistantName(assistantName)
  const status = settings.readOnly === readOnly ? (readOnly ? '已开启' : '已关闭')
    : (settings.readOnly ? '保存后开启' : '保存后关闭')

  return <>
    <Card>
      <CardContent>
        <FieldGroup>
          <div className="grid items-center gap-4 @md/field-group:grid-cols-2 @md/field-group:gap-6">
            <div className="flex min-w-0 items-center gap-3">
              <Avatar size="lg"><AvatarFallback><AssistantCat portrait /></AvatarFallback></Avatar>
              <div className="min-w-0">
                <p className="font-semibold wrap-anywhere"><bdi>{invalid ? DEFAULT_ASSISTANT_NAME : assistantName.trim() || DEFAULT_ASSISTANT_NAME}</bdi></p>
                <FieldDescription>侧栏与聊天窗预览</FieldDescription>
              </div>
            </div>
            <Field data-invalid={invalid}>
              <div className="flex items-center justify-between gap-2">
                <FieldLabel htmlFor="assistant-name">助理名称</FieldLabel>
                <span className="text-xs text-muted-foreground tabular-nums">{assistantName.length} / 16</span>
              </div>
              <Input id="assistant-name" maxLength={16} autoComplete="off" value={assistantName}
                placeholder={DEFAULT_ASSISTANT_NAME} disabled={busy} aria-invalid={invalid} aria-describedby="assistant-name-hint"
                onChange={e => setSettings({ ...settings, assistantName: e.target.value })} />
              {invalid ? <FieldError id="assistant-name-hint">请移除名称中的特殊控制字符。</FieldError>
                : <FieldDescription id="assistant-name-hint">留空使用「{DEFAULT_ASSISTANT_NAME}」。</FieldDescription>}
            </Field>
          </div>
        </FieldGroup>
      </CardContent>
    </Card>
    <Card>
      <PreferenceRow id="assistant-model" label="主模型" description={<>用于对话、历史整理、私聊处理和技能提炼。
        <a href="/models" target="_blank" rel="noopener noreferrer" onClick={onConfigure} onAuxClick={onConfigure}
          className="inline-flex items-center whitespace-nowrap">模型配置<ArrowUpRight aria-hidden="true" className="size-4" /></a></>}>
        <Field>
          <Select value={model || ''} disabled={busy || !models.length} onValueChange={id => {
            if (!id) return
            if (id === fallback) toast.info('原备用模型已选为主模型，已取消自动切换。')
            setSettings({ ...settings, model: id, fallback: id === fallback ? undefined : fallback })
          }}>
            <SelectTrigger id="assistant-model" className="w-full min-w-0">
              <SelectValue placeholder={models.length ? '请选择主模型' : '暂无可用模型'} />
            </SelectTrigger>
            <SelectContent>{models.map(m => <SelectItem key={m.id} value={m.id}>{m.label}{m.images ? ' · 支持看图' : ''}</SelectItem>)}</SelectContent>
          </Select>
          {!models.length ? <FieldDescription>请先在模型配置中启用对话模型，再返回这里选择并保存。</FieldDescription>
            : !model ? <FieldDescription>主模型尚未选择或配置已变化，请重新选择并保存。</FieldDescription>
            : models.length === 1 && <FieldDescription>启用第二个对话模型后可设置备用模型。</FieldDescription>}
        </Field>
      </PreferenceRow>
      {models.length > 1 && <>
        <Separator />
        <PreferenceRow id="assistant-fallback" label="备用模型" description="主模型断连、回复不完整、限流或服务暂不可用时，备用模型接手当前步骤。下一轮优先使用主模型。">
          <Field>
            <Select value={fallback ?? 'off'} disabled={busy || !model}
              onValueChange={value => { if (value) setSettings({ ...settings, fallback: value === 'off' ? undefined : value }) }}>
              <SelectTrigger id="assistant-fallback" className="w-full min-w-0"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="off">不自动切换</SelectItem>
                {models.filter(m => m.id !== model).map(m => <SelectItem key={m.id} value={m.id}>{m.label}{m.images ? ' · 支持看图' : ''}</SelectItem>)}
              </SelectContent>
            </Select>
            <FieldDescription>事件中枢也可使用备用模型。私聊处理和技能提炼只用主模型。</FieldDescription>
          </Field>
        </PreferenceRow>
      </>}
      <Separator />
      <ModelDetails />
    </Card>
    <Card>
      <CardContent>
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex items-center gap-2">
              <FieldLabel htmlFor="assistant-read-only">临时只读</FieldLabel>
              <Badge variant="outline">仅本次</Badge>
            </div>
            <FieldDescription>允许查询，暂停写入、委派和脚本执行。{folders
              ? '开启时取消个人目录的待确认变更，其他待确认操作只能查看或取消。'
              : '待确认的操作只能查看或取消。'}</FieldDescription>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
            <span role="status" className="text-sm text-muted-foreground">{status}</span>
            <Switch id="assistant-read-only" checked={settings.readOnly} disabled={busy}
              onCheckedChange={value => setSettings({ ...settings, readOnly: value })} />
          </div>
        </div>
      </CardContent>
      <Separator />
      <CardContent>
        <FieldDescription>最小化或切换对话时保留，关闭助理窗口或刷新页面后重置。已开启的后台私聊处理仍会继续。</FieldDescription>
      </CardContent>
    </Card>
  </>
}
