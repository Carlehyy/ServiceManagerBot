import { useState } from 'react'
import { toast } from 'sonner'
import { Field, FieldLabel } from '@/components/ui/field'
import { Spinner } from '@/components/ui/spinner'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ApiError } from '@/lib/api'
import { chatRoot, type ChatAttachment } from '@/lib/team-chat'
import { projectAddress } from '../coordination'
import { editable, type Project } from '../model'
import { projectRequest } from '../request'

export function SaveFile({ viewer, peer, projects, file, close, create }: {
  viewer: string
  peer: string
  projects: Project[]
  file: ChatAttachment
  close: () => void
  create: () => void
}) {
  const [projectId, select] = useState('')
  const [scope, choose] = useState('')
  const [pending, setPending] = useState(false)
  const eligible = projects.filter(p => editable(p) && (p.owned || p.tasks.some(t => t.mine && !t.cancelled && !t.group)))
  const project = eligible.find(p => p.id === projectId)
  const tasks = project?.tasks.filter(t => !t.cancelled && (project.owned || (t.mine && !t.group))) ?? []
  const ready = !!project && (scope === 'project' ? project.owned : tasks.some(t => t.id === scope))
  async function save() {
    if (!ready || pending) return
    setPending(true)
    try {
      await projectRequest('POST', chatRoot + '/save-file', {
        viewer, peer, project: projectId, task: scope === 'project' ? '' : scope, file: file.id,
      })
      toast.success('已保存到「' + project.name + '」', {
        action: { label: '查看资料', onClick: () => { location.hash = projectAddress(projectId, 'files') } },
      })
      close()
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : '未能保存，请重试')
    } finally {
      setPending(false)
    }
  }
  return <Dialog open onOpenChange={open => { if (!open && !pending) close() }}>
    <DialogContent className="grid-cols-1 sm:max-w-md" showCloseButton={!pending}>
      <DialogHeader>
        <DialogTitle>保存到项目资料</DialogTitle>
        <DialogDescription className="wrap-anywhere">项目成员将能查看「{file.name}」。仅复制这个文件，聊天记录保持私密。</DialogDescription>
      </DialogHeader>
      {!eligible.length ? <p className="text-sm">暂无可写入的项目或任务。</p> : <>
        <Field>
          <FieldLabel htmlFor="file-project">所属项目</FieldLabel>
          <Select disabled={pending} value={projectId} onValueChange={value => {
            select(value)
            choose(eligible.find(p => p.id === value)?.owned ? 'project' : '')
          }}>
            <SelectTrigger id="file-project" className="min-w-0 w-full"><SelectValue placeholder="选择所属项目" /></SelectTrigger>
            <SelectContent>
              {eligible.map(p => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
            </SelectContent>
          </Select>
        </Field>
        {project && <Field>
          <FieldLabel htmlFor="file-scope">保存位置</FieldLabel>
          <Select disabled={pending} value={scope} onValueChange={choose}>
            <SelectTrigger id="file-scope" className="min-w-0 w-full"><SelectValue placeholder="选择你负责的任务" /></SelectTrigger>
            <SelectContent>
              {project.owned && <SelectItem value="project">项目资料</SelectItem>}
              {tasks.map(t => <SelectItem key={t.id} value={t.id}>{t.title}</SelectItem>)}
            </SelectContent>
          </Select>
        </Field>}
      </>}
      <DialogFooter className="flex-row justify-end">
        <Button type="button" variant="outline" onClick={close} disabled={pending}>取消</Button>
        {eligible.length ? <Button type="button" disabled={!ready || pending} onClick={save}>
          {pending && <Spinner data-icon="inline-start" />}确认保存
        </Button> : <Button type="button" onClick={create}>新建项目</Button>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
