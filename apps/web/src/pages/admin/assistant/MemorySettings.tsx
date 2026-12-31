import { Fragment } from 'react'
import { Plus } from 'lucide-react'
import { Remove } from '@/components/assistant-learning'
import type { Space } from '@/components/personal-assistant'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Separator } from '@/components/ui/separator'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { PreferenceRow, type PreferencesProps } from './Preferences'

export function MemorySettings({ settings, setSettings, busy, memorySize, invalid, indexStatus }: PreferencesProps & {
  memorySize: number
  invalid: boolean
  indexStatus: string
}) {
  const rows = settings.memories
  function editEntry(index: number, update: Partial<Space['memories'][number]>) {
    setSettings({ ...settings, memories: rows.map((row, i) => i === index ? { ...row, ...update } : row) })
  }
  return <>
    <Card>
      <CardContent>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-medium tabular-nums">{memorySize} / 4096 字</span>
          <Button type="button" size="sm" variant="outline" disabled={busy || rows.length >= 64 || memorySize >= 4095 || invalid}
            onClick={() => setSettings({ ...settings, memories: [...rows, { text: '', source: 'member', paused: false }] })}>
            <Plus aria-hidden="true" data-icon="inline-start" />添加记忆
          </Button>
        </div>
        <FieldDescription>适用词用空格分隔。问题或选中的跟进事项须包含全部适用词。</FieldDescription>
      </CardContent>
      {rows.map((entry, index) => <Fragment key={index}>
        <Separator />
        <CardContent>
          <Field>
            <div className="flex flex-wrap items-center gap-2">
              <FieldLabel className="flex-1" htmlFor={'private-memory-' + index}>
                {entry.source === 'assistant' ? '对话确认' : '本人填写'} · {index + 1}
              </FieldLabel>
              <Button type="button" size="sm" variant="ghost" disabled={busy}
                onClick={() => editEntry(index, { paused: !entry.paused })}>{entry.paused ? '恢复' : '暂停'}</Button>
              <Remove title={'第 ' + (index + 1) + ' 条记忆'} busy={busy}
                remove={() => setSettings({ ...settings, memories: rows.filter((_, i) => i !== index) })} />
            </div>
            <Textarea autoFocus={!entry.text && index === rows.length - 1} id={'private-memory-' + index} aria-label={'长期记忆 ' + (index + 1)}
              placeholder="例如，周报先写结论，再列待办事项。" className="max-h-48 overflow-auto"
              maxLength={4096} disabled={busy} value={entry.text}
              onChange={e => editEntry(index, { text: e.target.value, source: 'member' })} />
            <Input aria-label={'适用范围 ' + (index + 1)} maxLength={64} disabled={busy}
              placeholder="适用词，例如 青禾 客户（留空通用）" value={entry.scope ?? ''}
              onChange={e => editEntry(index, { scope: e.target.value })} />
            {entry.paused && <FieldDescription>已暂停，不会用于后续对话</FieldDescription>}
          </Field>
        </CardContent>
      </Fragment>)}
    </Card>
    {indexStatus !== 'off' && <Card>
      <PreferenceRow id="index-memory" label="Hindsight 检索" toggle
        description={<>{indexStatus === 'offline' ? '检索暂不可用，已使用本地记忆。' :
          indexStatus === 'syncing' ? '正在同步记忆。' :
          indexStatus === 'shadow' ? '对照模式，检索不改变回答。' :
          indexStatus === 'recall' ? '按相关性优先提供匹配的记忆。' : ''}
          启用后向配置的服务同步已启用记忆并发送查询片段。关闭后清理索引。</>}>
        <Switch id="index-memory" checked={settings.indexing} disabled={busy}
          onCheckedChange={indexing => setSettings({ ...settings, indexing })} />
      </PreferenceRow>
    </Card>}
  </>
}
