import { useId, useState } from 'react'
import { Monitor } from 'lucide-react'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Field, FieldError, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { IconTile } from '@/components/reui/icon-tile'
import { Spinner } from '@/components/spinner'
import { ACP_HOST_NAME_MAX, type AcpHost } from './acpWorkspace'
import { pairingNameError } from './acpPairingFlow'

export function AcpHostEditDialog({ initial, current, saving, locked, close, save, returnFocusTo }: {
  initial: AcpHost
  current?: AcpHost
  saving: boolean
  locked: boolean
  close: () => void
  save: (name: string) => Promise<'success' | 'error' | 'conflict'>
  returnFocusTo: () => HTMLElement | null
}) {
  const id = useId()
  const [name, setName] = useState(initial.name)
  const [original, setOriginal] = useState(initial.name)
  const [notice, setNotice] = useState('')
  const error = pairingNameError(name)
  const canSave = current && name.trim() !== current.name && !error && !locked
  const submit = async () => {
    if (!current || !canSave) return
    if (current.name !== original) {
      setOriginal(current.name)
      setNotice(`当前名称已更新为「${current.name}」，请核对后再次保存。`)
      return
    }
    const result = await save(name.trim())
    if (result === 'conflict') setNotice('电脑信息已刷新，请核对后再次保存。')
  }
  return <Dialog open onOpenChange={open => { if (!open && !saving) close() }}>
    <DialogContent showCloseButton={!saving} returnFocusTo={returnFocusTo}>
      <DialogHeader>
        <div className="flex items-center gap-3 pe-7">
          <IconTile size="sm" variant="frame"><Monitor aria-hidden /></IconTile>
          <div className="flex min-w-0 flex-col gap-0.5 text-start">
            <DialogTitle>编辑电脑信息</DialogTitle>
            <DialogDescription className="wrap-anywhere">{current?.name ?? initial.name}</DialogDescription>
          </div>
        </div>
      </DialogHeader>
      <form className="flex min-w-0 flex-col gap-4" onSubmit={event => { event.preventDefault(); void submit() }}>
        <Field data-invalid={!!error || undefined}>
          <FieldLabel htmlFor={id}>电脑名称</FieldLabel>
          <Input id={id} value={name} maxLength={ACP_HOST_NAME_MAX} disabled={locked || !current}
            aria-invalid={!!error || undefined} aria-describedby={error ? `${id}-error` : undefined}
            onChange={event => { setName(event.target.value); setNotice('') }} />
          {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
        </Field>
        {!current ? <FieldError>这台电脑已从清单移除。</FieldError>
          : notice && <p role="status" className="text-sm text-muted-foreground wrap-anywhere">{notice}</p>}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={saving} onClick={close}>取消</Button>
          <Button type="submit" disabled={!canSave}>
            {saving && <Spinner aria-hidden data-icon="inline-start" />}{saving ? '保存中…' : '保存'}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}
