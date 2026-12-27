import { useState } from 'react'
import { Archive, ArchiveRestore, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { noteRequest } from './noteRequest'
import { ApiError } from '@/lib/api'
import { Alert, AlertTitle } from '@/components/reui/alert'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { Button } from '@/components/ui/button'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { RequiredMark } from '@/components/required-mark'
import { Spinner } from '@/components/spinner'
import { noteKinds, templates, type NoteRow } from './templates'

type Props = {
  note: NoteRow
  username: string
  archived: boolean
  close: () => void
  refresh: () => void
}

export function NoteActions({ note, username, archived, close, refresh }: Props) {
  const [title, setTitle] = useState(note.title)
  const [description, setDescription] = useState(note.description)
  const [confirm, setConfirm] = useState(false)
  const [pending, setPending] = useState<'save' | 'move' | 'delete'>()
  const [error, setError] = useState('')
  const [stale, setStale] = useState(false)
  const dirty = title.trim() !== note.title || description.trim() !== note.description
  const disabled = !!pending || stale
  const move = archived ? '恢复' : '归档'

  async function perform(action: 'save' | 'move' | 'delete') {
    if (disabled) return
    setPending(action)
    setError('')
    try {
      const target = { username, revision: note.revision }
      const url = '/api/notes/' + note.id
      if (action === 'delete') await noteRequest('delete', url, target)
      else
        await noteRequest('metadata', url, {
          ...target,
          title,
          description,
          archived: action === 'move' ? !archived : archived,
        })
      toast.success(action === 'delete' ? '笔记已删除' : action === 'save' ? '笔记信息已保存' : '笔记已' + move)
      refresh()
    } catch (e) {
      setConfirm(false)
      setPending(undefined)
      setStale(e instanceof ApiError && (e.status === 404 || e.status === 409))
      setError(e instanceof ApiError ? e.message : '操作失败，请检查连接后重试')
    }
  }

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open && !pending) close()
        }}
      >
        <DialogContent returnFocusTo={() => document.getElementById('notes-library')}>
          <DialogHeader>
            <DialogTitle>笔记信息</DialogTitle>
            <DialogDescription>
              {noteKinds[note.template] === 'doc' ? '文档' : '白板'} · {templates[note.template][1]}
              {archived && ' · 已归档'}
            </DialogDescription>
          </DialogHeader>
          <form
            className="flex min-w-0 flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault()
              if (dirty && title.trim()) void perform('save')
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="note-name">
                  标题
                  <RequiredMark />
                </FieldLabel>
                <Input
                  id="note-name"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  disabled={disabled}
                  required
                  maxLength={120}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="note-description">简介</FieldLabel>
                <Textarea
                  id="note-description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  disabled={disabled}
                  maxLength={300}
                  placeholder="留空时显示正文摘要"
                />
              </Field>
            </FieldGroup>
            {error && (
              <Alert variant="destructive">
                <AlertTitle>{error}</AlertTitle>
              </Alert>
            )}
            <DialogFooter className="flex-row flex-wrap items-center">
              <Button
                type="button"
                variant="destructive"
                className="mr-auto"
                disabled={disabled}
                onClick={() => setConfirm(true)}
              >
                <Trash2 data-icon="inline-start" />
                删除
              </Button>
              {stale ? (
                <Button type="button" onClick={refresh}>
                  刷新列表
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={disabled || !title.trim()}
                    onClick={() => void perform('move')}
                  >
                    {pending === 'move' ? (
                      <Spinner data-icon="inline-start" />
                    ) : archived ? (
                      <ArchiveRestore data-icon="inline-start" />
                    ) : (
                      <Archive data-icon="inline-start" />
                    )}
                    {dirty ? '保存并' + move : move}
                  </Button>
                  <Button type="submit" disabled={disabled || !dirty || !title.trim()}>
                    {pending === 'save' && <Spinner data-icon="inline-start" />}保存
                  </Button>
                </>
              )}
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <AlertDialog
        open={confirm}
        onOpenChange={(open) => {
          if (!pending) setConfirm(open)
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <Trash2 />
            </AlertDialogMedia>
            <AlertDialogTitle>删除笔记？</AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">
              将永久删除「{note.title}」及其内容，删除后无法恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel variant="ghost" disabled={disabled}>
              取消
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={disabled}
              onClick={(e) => {
                e.preventDefault()
                void perform('delete')
              }}
            >
              {pending ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" />}确认删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
