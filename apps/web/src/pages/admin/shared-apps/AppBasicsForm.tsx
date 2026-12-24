import { useState } from 'react'
import { toast } from 'sonner'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Field, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/spinner'
import { AppIconPicker } from './AppIconPicker'
import { AppCategorySelect } from './AppCategorySelect'
import { saveAppBasics, sharedAppsErrorMessage, type SharedApp, type SharedAppBasics } from './sharedAppsApi'

export function AppBasicsForm({ app, saved, close, busy, setBusy }: {
  app: SharedApp | null; saved: (app: SharedApp) => void; close: () => void
  busy: boolean; setBusy: (busy: boolean) => void
}) {
  const [values, setValues] = useState<SharedAppBasics>({
    name: app?.name ?? '', description: app?.description ?? '', category: app?.category ?? 'tools',
  })
  const [error, setError] = useState('')
  async function submit() {
    if (busy || !values.name.trim()) return
    setBusy(true)
    setError('')
    try {
      const next = await saveAppBasics(app, values)
      saved(next)
      if (app) toast.success('基本信息已保存')
    } catch (cause) { setError(sharedAppsErrorMessage(cause, '保存失败，请重试')) }
    finally { setBusy(false) }
  }
  return <form className="flex flex-col gap-4" onSubmit={event => { event.preventDefault(); void submit() }}>
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="web-name">应用名称<RequiredMark /></FieldLabel>
        <Input id="web-name" required maxLength={60} placeholder="如工单时限计算器" disabled={busy}
          value={values.name} onChange={event => setValues({ ...values, name: event.target.value })} />
      </Field>
      <Field>
        <FieldLabel htmlFor="web-category">应用分类</FieldLabel>
        <AppCategorySelect id="web-category" label="应用分类" value={values.category}
          onChange={category => setValues({ ...values, category })} disabled={busy} />
      </Field>
      <AppIconPicker app={app} value={values.appIcon} color={values.iconColor} busy={busy} setBusy={setBusy}
        onChange={patch => setValues(current => ({ ...current, ...patch }))} />
      <Field>
        <FieldLabel htmlFor="web-desc">用途说明</FieldLabel>
        <Textarea id="web-desc" rows={3} maxLength={300} disabled={busy} placeholder="这个应用能帮团队做什么？"
          value={values.description} onChange={event => setValues({ ...values, description: event.target.value })} />
      </Field>
      {error && <FieldError>{error}</FieldError>}
    </FieldGroup>
    <DialogFooter>
      <Button type="button" variant="ghost" disabled={busy} onClick={close}>取消</Button>
      <Button type="submit" disabled={busy || !values.name.trim()}>{busy && <Spinner data-icon="inline-start" />}{app ? '保存' : '创建应用'}</Button>
    </DialogFooter>
  </form>
}

export function AppBasicsDialog({ app, close, saved }: {
  app: SharedApp | null; close: () => void; saved: (app: SharedApp) => void
}) {
  const [busy, setBusy] = useState(false)
  return <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <DialogContent className="sm:max-w-lg" showCloseButton={!busy}>
      <DialogHeader>
        <DialogTitle>{app ? '编辑基本信息' : '新建应用'}</DialogTitle>
        <DialogDescription>{app
          ? app.published ? '保存后，应用市场将同步显示修改后的信息。' : '修改应用名称、分类、图标和用途说明。'
          : '创建后仅自己可见。你可以下载模板，也可以直接上传已有网页。'}</DialogDescription>
      </DialogHeader>
      <AppBasicsForm app={app} saved={saved} close={close} busy={busy} setBusy={setBusy} />
    </DialogContent>
  </Dialog>
}
