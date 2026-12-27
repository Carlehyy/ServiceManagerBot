import { useId, useState } from 'react'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Field, FieldLabel, FieldContent, FieldDescription } from '@/components/ui/field'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/spinner'
import { Badge } from '@/components/reui/badge'
import { addPresets, presets, sourceKey } from './newsPresets'
import type { Settings } from './NewsControls'

const groups = [...new Set(presets.map((p) => p.group))]

export function NewsLibrary({
  settings,
  pending,
  save,
  close,
}: {
  settings: Settings
  pending: boolean
  save: (s: Settings) => Promise<boolean>
  close: () => void
}) {
  const prefix = useId()
  const [q, search] = useState('')
  const [selected, select] = useState<string[]>([])
  const [enabled, enable] = useState(!settings.enabled)
  const known = new Set(settings.sources.map((s) => sourceKey(s.url)))
  const visible = presets.filter((p) =>
    [p.group, p.name, p.about, p.url].join(' ').toLowerCase().includes(q.trim().toLowerCase()),
  )
  const capacity = 40 - settings.sources.length
  async function add() {
    const sources = addPresets(settings.sources, selected, enabled)
    if (sources.length > settings.sources.length && (await save({ ...settings, sources }))) close()
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !pending) close()
      }}
    >
      <DialogContent className="flex flex-col overflow-hidden sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>预置信源库</DialogTitle>
          <DialogDescription>选择公开订阅，已添加的信源会保留原配置。还可添加 {capacity} 个。</DialogDescription>
        </DialogHeader>
        <Input
          aria-label="搜索预置信源"
          placeholder="搜索名称、方向或域名"
          value={q}
          onChange={(e) => search(e.target.value)}
        />
        <div className="flex min-h-0 flex-col gap-6 overflow-y-auto overscroll-contain p-1">
          {groups.map((group) => {
            const matches = visible.filter((p) => p.group === group)
            if (!matches.length) return null
            return (
              <section key={group} className="flex flex-col gap-3">
                <h3 className="text-sm font-semibold">{group}</h3>
                <div className="grid gap-4 sm:grid-cols-2">
                  {matches.map((p) => {
                    const id = prefix + presets.indexOf(p)
                    const added = known.has(sourceKey(p.url))
                    const active = selected.includes(p.url)
                    return (
                      <Field key={p.url} orientation="horizontal">
                        <Checkbox
                          id={id}
                          checked={added || active}
                          disabled={pending || added || (!active && selected.length >= capacity)}
                          onCheckedChange={(v) =>
                            select((prev) => (v === true ? [...prev, p.url] : prev.filter((url) => url !== p.url)))
                          }
                        />
                        <FieldContent>
                          <div className="flex flex-wrap items-center gap-2">
                            <FieldLabel htmlFor={id}>{p.name}</FieldLabel>
                            {added && <Badge variant="outline">已添加</Badge>}
                          </div>
                          <FieldDescription>{p.about}</FieldDescription>
                        </FieldContent>
                      </Field>
                    )
                  })}
                </div>
              </section>
            )
          })}
          {!visible.length && (
            <div role="status" className="flex items-center justify-between gap-2 text-sm">
              没有匹配的信源
              <Button variant="outline" size="sm" onClick={() => search('')}>
                清空搜索
              </Button>
            </div>
          )}
        </div>
        <Field orientation="horizontal">
          <Switch id={prefix + 'auto'} checked={enabled} onCheckedChange={enable} disabled={pending} />
          <FieldContent>
            <FieldLabel htmlFor={prefix + 'auto'}>参与自动采集</FieldLabel>
            <FieldDescription>
              {!enabled
                ? '添加后暂停，可手动试抓。'
                : settings.enabled
                  ? '保存后将按计划采集、调用模型并发布。'
                  : '总开关已关闭，启用后才会定时采集。'}
            </FieldDescription>
          </FieldContent>
        </Field>
        <DialogFooter>
          <Button variant="ghost" disabled={pending} onClick={close}>
            取消
          </Button>
          <Button disabled={!selected.length || pending} onClick={() => void add()}>
            {pending && <Spinner />}添加所选（{selected.length}）
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
