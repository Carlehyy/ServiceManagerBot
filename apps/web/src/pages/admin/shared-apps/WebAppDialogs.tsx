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
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { AppBasicsForm } from './AppBasicsForm'
import { createWebDraft, downloadWebPackage, changeWebVersion, setSharedAppPublished, sharedAppsErrorMessage, uploadWebApp, webAppVersions, type SharedApp, type WebVersion } from './sharedAppsApi'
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
      const { saveZip } = await import('./webAppDownload')
      saveZip(templateZip(kind), `smbot-${kind}-starter.zip`)
    } catch { toast.error('模板下载失败，请重试') }
    finally { setPending('') }
  }
  return <Dialog open onOpenChange={close}><DialogContent>
    <DialogHeader><DialogTitle>开发模板</DialogTitle>
      <DialogDescription>下载并解压，把整个文件夹和需求交给 AI。按模板说明生成文件后，返回应用上传。</DialogDescription></DialogHeader>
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
  app: SharedApp; close: () => void; preview: (app: SharedApp) => void
}) {
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const separate = app.kind !== 'web'
  const [templates, setTemplates] = useState(false)
  const zip = file?.name.toLowerCase().endsWith('.zip')
  const [version, setVersion] = useState(app.web ? '' : '1.0.0')
  const [releaseNotes, setNotes] = useState('')
  async function submit() {
    if (!file || busy) return
    if (!/\.(html|zip)$/i.test(file.name)) return setError('请选择 HTML 或 ZIP 文件')
    if (!file.size || file.size > 4 * 1024 * 1024) return setError('文件不能为空或超过 4 MiB')
    setBusy(true)
    setError('')
    try {
      const data = await fileData(file)
      const suffix = ' · 网页版'
      const name = separate ? Array.from(app.name).slice(0, 60 - suffix.length).join('') + suffix : app.name
      const pkg = zip ? { format: 'zip' as const, data }
        : { format: 'html' as const, data, name, description: app.description, version, releaseNotes }
      const next = separate ? await createWebDraft(app, pkg) : await uploadWebApp(app, pkg)
      preview(next)
      toast.success('已保存私人草稿，返回「我的应用」，点「… → 开发应用」发布')
    } catch (cause) { setError(sharedAppsErrorMessage(cause, '上传失败，请重试')) }
    finally { setBusy(false) }
  }
  if (templates) return <TemplateDialog close={() => setTemplates(false)} />
  return <Dialog open onOpenChange={() => { if (!busy) close() }}>
    <DialogContent showCloseButton={!busy} className="flex flex-col overflow-hidden">
      <DialogHeader><DialogTitle className="wrap-anywhere">{separate ? '开发应用' : '上传应用'} · {app.name}</DialogTitle>
        <DialogDescription>{separate ? '上传后新建独立的私人网页应用，原应用和共享链接保持不变，历史记录不会同步。'
          : app.web?.draftId ? '上传成功后替换已有的私人草稿，当前发布版保持不变。' : '上传后仅自己可预览，确认可用后再发布。'}</DialogDescription></DialogHeader>
      <form className="flex min-h-0 flex-col gap-4" onSubmit={event => { event.preventDefault(); void submit() }}>
        <FieldGroup className="-mx-1 min-h-0 overflow-y-auto px-1 py-1">
          <Field>
            <FieldLabel htmlFor="web-file">应用文件<RequiredMark /></FieldLabel>
            <Input id="web-file" type="file" required accept=".html,.zip" disabled={busy} onChange={event => {
              const next = event.target.files?.[0] ?? null
              setError('')
              setFile(next)
            }} />
            <FieldDescription>上传不超过 4 MiB 的自包含 HTML 或标准 ZIP 发布包。网页不能联网，刷新后输入会清空。</FieldDescription>
          </Field>
          {separate && !file && <div>
            <Button type="button" variant="outline" size="sm" onClick={() => setTemplates(true)}>
              <Download data-icon="inline-start" />下载模板
            </Button>
          </div>}
          {file && !zip && <>
            <Field><FieldLabel htmlFor="web-version">版本号<RequiredMark /></FieldLabel>
              <Input id="web-version" required maxLength={32} placeholder="如 1.1.0" value={version} onChange={e => setVersion(e.target.value)} /></Field>
            <Field><FieldLabel htmlFor="web-notes">更新说明</FieldLabel>
              <Textarea id="web-notes" rows={2} maxLength={300} value={releaseNotes} onChange={e => setNotes(e.target.value)} /></Field>
          </>}
          {zip && <FieldDescription>{separate ? '网页版使用 app.json 中的名称和说明。' : '读取 app.json 中的版本号和更新说明，保留应用基本信息。'}ZIP 根目录需包含 index.html，可选 icon.png。</FieldDescription>}
        </FieldGroup>
        <ErrorNotice error={error} />
        <DialogFooter><Button type="button" variant="ghost" disabled={busy} onClick={close}>取消</Button>
          <Button type="submit" disabled={busy || !file}>{busy && <Spinner data-icon="inline-start" />}保存并预览</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog>
}

export function DeveloperDialog({ id, close, preview, saved }: {
  id: string; close: () => void; preview: (app: SharedApp) => void; saved: (app: SharedApp) => void
}) {
  const [details, setDetails] = useState<Awaited<ReturnType<typeof webAppVersions>> | null>(null)
  const [error, setError] = useState('')
  const [reload, setReload] = useState(0)
  const [busy, setBusy] = useState(false)
  const [step, setStep] = useState<'upload' | 'templates' | null>(null)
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
  async function download(versionId: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const { releaseZip, saveZip } = await import('./webAppDownload')
      const pkg = await downloadWebPackage(id, versionId)
      saveZip(releaseZip(pkg), `${pkg.name}-${pkg.version}.zip`)
    } catch (cause) { setError(sharedAppsErrorMessage(cause, '下载失败，请重试')) }
    finally { setBusy(false) }
  }
  if (step === 'templates') return <TemplateDialog close={() => setStep(null)} />
  if (step === 'upload' && app) return <WebUploadDialog app={app} close={() => setStep(null)} preview={preview} />
  const first = !!app?.web && app.web.draftId === app.web.id
  const current = app?.web && !first ? app.web : null
  return <Dialog open onOpenChange={open => { if (!open && !busy) close() }}>
    <DialogContent showCloseButton={!busy} className="flex flex-col overflow-hidden sm:max-w-xl">
      <DialogHeader><DialogTitle className="wrap-anywhere">开发应用{app && ' · ' + app.name}</DialogTitle>
        <DialogDescription>草稿仅自己可见。发布和回退保留原链接、基本信息和共享设置。</DialogDescription></DialogHeader>
      <ErrorNotice error={error} retry={() => setReload(v => v + 1)} />
      {!details && !error && <Skeleton className="h-28 w-full" role="status" aria-label="正在加载版本" />}
      {details && app && <Tabs defaultValue="files" className="min-h-0 gap-4">
        <TabsList aria-label="开发应用设置">
          <TabsTrigger value="files" disabled={busy}>版本与文件</TabsTrigger>
          <TabsTrigger value="basics" disabled={busy}>基本信息</TabsTrigger>
        </TabsList>
        <TabsContent value="basics" className="min-h-0 overflow-y-auto">
          <div className="p-1"><AppBasicsForm app={app} saved={saved} close={close} busy={busy} setBusy={setBusy} /></div>
        </TabsContent>
        <TabsContent value="files" className="min-h-0 overflow-y-auto">
          <div className="flex flex-col gap-4 p-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 flex-1 text-sm font-medium wrap-anywhere">
                {current ? '当前版本 · ' + current.version : first ? '尚未发布' : '还没有上传应用'}
              </span>
              <Badge variant={app.published ? 'success-light' : 'outline'}>{app.published ? '已共享' : '私人'}</Badge>
              {app.web && <Button type="button" variant="outline" disabled={busy} onClick={() => void change('share')}>
                {app.published ? '关闭共享' : first ? '发布并共享' : '开启共享'}</Button>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" disabled={busy} onClick={() => setStep('upload')}><Upload data-icon="inline-start" />上传应用</Button>
              <Button type="button" variant="outline" disabled={busy} onClick={() => setStep('templates')}><Download data-icon="inline-start" />下载模板</Button>
              {current && <Button type="button" variant="outline" disabled={busy} onClick={() => void download(current.id)}>
                <Download data-icon="inline-start" />下载当前应用</Button>}
              {first && app.web && <Button type="button" variant="outline" disabled={busy} onClick={() => void download(app.web!.id)}>
                <Download data-icon="inline-start" />下载草稿</Button>}
              {busy && <Spinner />}
            </div>
            <p className="text-xs text-muted-foreground">{app.web
              ? '下载的是 ZIP 发布包，请另存工程源码。'
              : '可直接上传自包含 HTML 或标准 ZIP 发布包，也可下载模板交给 AI 开发。'}</p>
            {app.web && <h3 className="text-sm font-medium">版本记录</h3>}
            {details.versions.map(v => <section key={v.id} className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={v.state === 'draft' ? 'info-light' : 'outline'}>
                    {{ draft: '草稿', current: '当前', history: '历史' }[v.state]}</Badge>
                  <span className="min-w-0 text-sm font-medium wrap-anywhere">{v.version}</span>
                </div>
                <p className="text-xs text-muted-foreground wrap-anywhere">{formatSharedAppTime(v.createdAt)} {v.releaseNotes}</p>
              </div>
              {v.state !== 'current' && <div className="flex items-center gap-1">
                {!first && v.state === 'draft' && <Button type="button" variant="ghost" size="icon-sm" aria-label="下载草稿" title="下载草稿"
                  disabled={busy} onClick={() => void download(v.id)}><Download /></Button>}
                {v.state === 'draft' && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => preview(app)}>预览</Button>}
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void change('activate', v)}>
                  {v.state === 'draft' ? first ? '私人发布' : '发布新版' : '回退'}</Button>
                <Button type="button" variant="ghost" size="icon-sm" disabled={busy} aria-label={`删除版本 ${v.version}`} onClick={() => setRemove(v)}><Trash2 /></Button>
              </div>}
            </section>)}
          </div>
        </TabsContent>
      </Tabs>}
      <AlertDialog open={!!remove} onOpenChange={open => { if (!open && !busy) setRemove(null) }}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader><AlertDialogTitle>删除版本 {remove?.version}？</AlertDialogTitle>
            <AlertDialogDescription>{first ? '删除后保留应用的基本信息，你可以重新上传。' : '删除后将无法恢复此版本。'}</AlertDialogDescription></AlertDialogHeader>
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
