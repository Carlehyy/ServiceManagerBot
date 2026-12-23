import { AppCategorySelect } from './AppCategorySelect'
import type { AppCategory } from '../../../../../smbot/src/admin/shared-app-categories'
import { useEffect, useState } from 'react'
import { Download, FileCode2, Package, Trash2, Upload } from 'lucide-react'
import { toast } from 'sonner'
import { AlertDialogContent, DialogContent } from '@/components/dialog-content'
import { RequiredMark } from '@/components/required-mark'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Spinner } from '@/components/spinner'
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Field, FieldDescription, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import { Textarea } from '@/components/ui/textarea'
import { changeWebVersion, setSharedAppPublished, sharedAppsErrorMessage, uploadWebApp, webAppVersions, type SharedApp, type WebVersion } from './sharedAppsApi'
import { formatSharedAppTime } from './sharedAppsFlow'

function ErrorNotice({ error, retry }: { error: string; retry?: () => void }) {
  if (!error) return null
  return <Alert variant="destructive"><AlertTitle>操作未完成</AlertTitle><AlertDescription>{error}</AlertDescription>
    {retry && <AlertAction><Button type="button" variant="outline" size="sm" onClick={retry}>重试</Button></AlertAction>}</Alert>
}

export function TemplateDialog({ close }: { close: () => void }) {
  const [pending, setPending] = useState('')
  async function download(kind: 'html' | 'vite') {
    setPending(kind)
    try {
      const { templateZip } = await import('./templates')
      const bytes = Uint8Array.from(templateZip(kind))
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/zip' }))
      const link = document.createElement('a')
      link.href = url
      link.download = `smbot-${kind}-starter.zip`
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 30000)
    } catch { toast.error('模板下载失败，请重试') }
    finally { setPending('') }
  }
  return <Dialog open onOpenChange={close}><DialogContent>
    <DialogHeader><DialogTitle>开发模板</DialogTitle>
      <DialogDescription>下载并解压，把整个文件夹和需求交给 AI。按模板说明生成文件后，在这里上传。</DialogDescription></DialogHeader>
    {([
      ['html', '基础 HTML', '从工单时限计算器开始，无需安装工具。修改后上传 index.html。', FileCode2],
      ['vite', 'Vite + TypeScript', '工单分析看板，含筛选和图表。构建后上传 dist/app.zip。', Package],
    ] as const).map(([kind, title, desc, Icon]) => <section key={kind} className="flex items-center gap-3">
      <Icon aria-hidden className="shrink-0 text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h3 className="text-sm font-medium">{title}</h3><p className="text-xs text-muted-foreground">{desc}</p>
      </div>
      <Button type="button" variant="outline" aria-label={`下载 ${title} 模板`} disabled={!!pending} onClick={() => void download(kind)}>
        {pending === kind ? <Spinner data-icon="inline-start" /> : <Download data-icon="inline-start" />}下载
      </Button>
    </section>)}
  </DialogContent></Dialog>
}

function fileData(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1])
    reader.onerror = () => reject(new Error('无法读取文件，请重新选择'))
    reader.readAsDataURL(file)
  })
}

export function WebUploadDialog({ app, close, preview }: {
  app: SharedApp | null; close: () => void; preview: (app: SharedApp) => void
}) {
  const [category, setCategory] = useState<AppCategory>('tools')
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const zip = file?.name.toLowerCase().endsWith('.zip')
  const [name, setName] = useState(app?.name ?? '')
  const [description, setDescription] = useState(app?.description ?? '')
  const [version, setVersion] = useState(app ? '' : '1.0.0')
  const [releaseNotes, setNotes] = useState('')
  async function submit() {
    if (!file || busy) return
    if (!/\.(html|zip)$/i.test(file.name)) return setError('请选择 HTML 或 ZIP 文件')
    if (!file.size || file.size > 4 * 1024 * 1024) return setError('文件不能为空或超过 4 MiB')
    setBusy(true)
    setError('')
    try {
      const data = await fileData(file)
      const next = await uploadWebApp(app, zip ? { format: 'zip', data } : { format: 'html', data, name, description, version, releaseNotes }, app ? undefined : category)
      preview(next)
      toast.success('已保存私人草稿，返回「我的应用」后可在「版本管理」中发布')
    } catch (cause) { setError(sharedAppsErrorMessage(cause, '上传失败，请重试')) }
    finally { setBusy(false) }
  }
  return <Dialog open onOpenChange={() => { if (!busy) close() }}>
    <DialogContent showCloseButton={!busy} className="flex flex-col overflow-hidden">
      <DialogHeader><DialogTitle>{app ? '上传新版本' : '上传网页'}</DialogTitle>
        <DialogDescription>{app?.web?.draftId ? '上传成功后替换已有的私人草稿，当前发布版保持不变。' : '上传后仅自己可预览，确认可用后再发布。'}</DialogDescription></DialogHeader>
      <form className="flex min-h-0 flex-col gap-4" onSubmit={event => { event.preventDefault(); void submit() }}>
        <FieldGroup className="-mx-1 min-h-0 overflow-y-auto px-1 py-1">
          <Field>
            <FieldLabel htmlFor="web-file">应用文件<RequiredMark /></FieldLabel>
            <Input id="web-file" type="file" required accept=".html,.zip" disabled={busy} onChange={event => {
              const next = event.target.files?.[0] ?? null
              setError('')
              setFile(next)
              if (!app && next) setName(next.name.replace(/\.html$/i, '').slice(0, 60))
            }} />
            <FieldDescription>上传不超过 4 MiB 的自包含 HTML 或标准 ZIP 发布包。网页不能联网，刷新后输入会清空。</FieldDescription>
          </Field>
          {!app && <Field>
            <FieldLabel htmlFor="web-category">应用分类</FieldLabel>
            <AppCategorySelect id="web-category" label="应用分类" value={category} onChange={setCategory} disabled={busy} />
          </Field>}
          {file && !zip && <>
            <div className="grid gap-3 sm:grid-cols-[2fr_1fr]">
              <Field><FieldLabel htmlFor="web-name">应用名称<RequiredMark /></FieldLabel>
                <Input id="web-name" required maxLength={60} value={name} onChange={e => setName(e.target.value)} /></Field>
              <Field><FieldLabel htmlFor="web-version">版本号<RequiredMark /></FieldLabel>
                <Input id="web-version" required maxLength={32} placeholder="如 1.1.0" value={version} onChange={e => setVersion(e.target.value)} /></Field>
            </div>
            <Field><FieldLabel htmlFor="web-desc">用途说明</FieldLabel>
              <Textarea id="web-desc" rows={2} maxLength={300} value={description} onChange={e => setDescription(e.target.value)} /></Field>
            {app && <Field><FieldLabel htmlFor="web-notes">更新说明</FieldLabel>
              <Textarea id="web-notes" rows={2} maxLength={300} value={releaseNotes} onChange={e => setNotes(e.target.value)} /></Field>}
          </>}
          {zip && <FieldDescription>从 app.json 读取应用信息。ZIP 根目录还需包含 index.html，可选 icon.png。</FieldDescription>}
        </FieldGroup>
        <ErrorNotice error={error} />
        <DialogFooter><Button type="button" variant="ghost" disabled={busy} onClick={close}>取消</Button>
          <Button type="submit" disabled={busy || !file}>{busy && <Spinner data-icon="inline-start" />}保存并预览</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

export function VersionDialog({ id, close, upload, preview, saved }: {
  id: string; close: () => void; upload: (app: SharedApp) => void; preview: (app: SharedApp) => void; saved: (app: SharedApp | null) => void
}) {
  const [details, setDetails] = useState<Awaited<ReturnType<typeof webAppVersions>> | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState(false)
  const [remove, setRemove] = useState<WebVersion | null>(null)
  useEffect(() => {
    let active = true
    setError('')
    setDetails(null)
    void webAppVersions(id).then(result => { if (active) setDetails(result) })
      .catch(cause => { if (active) setError(sharedAppsErrorMessage(cause, '版本加载失败，请重试')) })
    return () => { active = false }
  }, [id, reload])
  const app = details?.app
  async function change(type: 'activate' | 'remove' | 'share', version?: WebVersion) {
    if (!app || busy) return
    setBusy(true)
    setError('')
    try {
      const result = type === 'share' ? await setSharedAppPublished(app, !app.published)
        : await changeWebVersion(app, version!.id, type)
      saved(result)
      toast.success(type === 'share' ? (app.published ? '已关闭共享' : '团队成员现在可以使用') :
        type === 'remove' ? '版本已删除' : version?.state === 'draft' ? '已发布新版本' : '已回退到所选版本')
    } catch (cause) { setError(sharedAppsErrorMessage(cause, '更新失败，请重试')) }
    finally { setBusy(false); setRemove(null) }
  }
  const first = app?.web?.draftId === app?.web?.id
  return <Dialog open onOpenChange={() => { if (!busy) close() }}>
    <DialogContent showCloseButton={!busy} className="flex flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader><DialogTitle className="wrap-anywhere">{app?.name ?? '版本管理'}</DialogTitle>
        <DialogDescription>草稿仅自己可见。发布和回退都保留原链接与共享设置，最多保留十个历史版本。</DialogDescription></DialogHeader>
      <ErrorNotice error={error} retry={() => setReload(v => v + 1)} />
      {!details && !error && <Skeleton className="h-28 w-full" role="status" aria-label="正在加载版本" />}
      {details && app && <>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="outline">{app.published ? '已共享' : '私人'}</Badge>
          <Button type="button" variant="outline" disabled={busy} onClick={() => void change('share')}>
            {app.published ? '关闭共享' : first ? '发布并共享' : '开启共享'}</Button>
          <Button type="button" disabled={busy} onClick={() => upload(app)}><Upload data-icon="inline-start" />上传新版本</Button>
          {busy && <Spinner />}
        </div>
        <div className="flex min-h-0 flex-col gap-4 overflow-y-auto">
          {details.versions.map(v => <section key={v.id} className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={v.state === 'draft' ? 'info-light' : 'outline'}>
                  {{ draft: '草稿', current: '当前', history: '历史' }[v.state]}</Badge>
                <h3 className="min-w-0 text-sm font-medium wrap-anywhere">{v.name} · {v.version}</h3>
              </div>
              <p className="text-xs text-muted-foreground wrap-anywhere">{formatSharedAppTime(v.createdAt)} {v.releaseNotes}</p>
            </div>
            {v.state !== 'current' && <div className="flex items-center gap-1">
              {v.state === 'draft' && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => preview(app)}>预览</Button>}
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void change('activate', v)}>
                {v.state === 'draft' ? first ? '私人发布' : '发布新版' : '回退'}</Button>
              <Button type="button" variant="ghost" size="icon-sm" disabled={busy} aria-label={`删除版本 ${v.version}`} onClick={() => setRemove(v)}><Trash2 /></Button>
            </div>}
          </section>)}
        </div>
      </>}
      <AlertDialog open={!!remove} onOpenChange={open => { if (!open && !busy) setRemove(null) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader><AlertDialogTitle>删除版本 {remove?.version}？</AlertDialogTitle>
            <AlertDialogDescription>{first ? '这是唯一的草稿，删除后应用也将移除。' : '删除后将无法恢复此版本。'}</AlertDialogDescription></AlertDialogHeader>
          <AlertDialogFooter><AlertDialogCancel variant="ghost" disabled={busy}>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={busy} onClick={event => {
              event.preventDefault()
              if (remove) void change('remove', remove)
            }}>{busy && <Spinner data-icon="inline-start" />}删除</AlertDialogAction></AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </DialogContent>
  </Dialog>
}
