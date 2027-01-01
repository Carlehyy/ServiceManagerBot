import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { api } from '@/lib/api'
import type { Evidence, EvidenceAccess } from './file-preview/reportEvidence'
import { QRCodeCanvas } from 'qrcode.react'
import { Badge } from '@/components/reui/badge'
import { Skeleton } from '@/components/ui/skeleton'
import { ArtifactCard } from './file-preview/ArtifactCard'
import { folderUrl, type FolderPreview } from './assistant-chat/folder'
import type { AssistantMessage } from './assistant-context'

const FilePreview = lazy(() => import('./file-preview/FilePreview').then(m => ({ default: m.FilePreview })))
export type Artifact = { id: string; series: string; name: string; version: number; size: number; report?: boolean }
type WorkingFile = { name: string; text: string }
export const resource = (id: string) => '/api/personal-assistant?artifact=' + encodeURIComponent(id)

export function ReplyArtifact({ message, items, show, actions }: {
  actions?: ReactNode
  message: AssistantMessage; items: Artifact[]; show: (id: string) => void
}) {
  const content = message.content
  if (message.role !== 'assistant' || content?.version !== 1 || !Array.isArray(content.blocks)) return null
  const block = content.blocks.find(b => b?.type === 'file')
  if (!block) return null
  const item = items.find(i => i.id === block.id)
  if (!item) return <span className="text-xs text-muted-foreground">成果已删除或不可用</span>
  return <ArtifactCard actions={actions} path={item.name} size={item.size} preview={() => show(item.id)}
    download={resource(item.id) + '&download=1'}>
    <Badge variant="secondary">{item.report ? '个人报告 · Markdown' : '个人工作文件'}</Badge><span>第 {item.version} 版</span>
  </ArtifactCard>
}

// A QR is provided by the verified plugin receipt. Its value is encoded
// locally and is never used as an image URL or fetched by the browser.
export function ReplyQr({ value, show }: { value: string; show: (image: Blob) => void }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [image, setImage] = useState<{ blob: Blob; url: string }>()
  useEffect(() => {
    let active = true
    let url = ''
    canvas.current?.toBlob(blob => {
      if (!active || !blob) return
      url = URL.createObjectURL(blob)
      setImage({ blob, url })
    })
    return () => { active = false; if (url) URL.revokeObjectURL(url) }
  }, [value])
  return <>
    <QRCodeCanvas ref={canvas} role="img" aria-label="本次生成的二维码" className="max-w-full self-start"
      value={value} size={240} level="M" marginSize={4} />
    {image && <ArtifactCard path="二维码.png" size={image.blob.size} download={image.url} preview={() => show(image.blob)}>
      <span>二维码图片</span>
    </ArtifactCard>}
  </>
}

const desktop = '(min-width: 64rem)'
function subscribe(update: () => void) {
  const media = window.matchMedia(desktop)
  media.addEventListener('change', update)
  return () => media.removeEventListener('change', update)
}
export function usePreviewDock(full: boolean) {
  const wide = useSyncExternalStore(subscribe, () => window.matchMedia(desktop).matches, () => false)
  return full && wide
}

// Working files are already present in the authenticated workspace response.
// Never send their contents back to an arbitrary preview service.
function LocalPreview({ file, docked, close }: { file: WorkingFile | { name: string; image: Blob }; docked: boolean; close: () => void }) {
  const [source, setSource] = useState('')
  const content = 'image' in file ? file.image : file.text
  useEffect(() => {
    const url = URL.createObjectURL(typeof content === 'string' ? new Blob([content], { type: 'text/plain;charset=utf-8' }) : content)
    setSource(url)
    return () => URL.revokeObjectURL(url)
  }, [content])
  return source ? <FilePreview path={file.name} docked={docked} url={source} previewUrl={source} close={close} /> : null
}

async function readSources(url: string, signal: AbortSignal) {
  let before = 1025
  for (;;) {
    const page = before === 1025 ? '' : '&before=' + before
    const result = await api<Evidence>('GET', url + '&source=1' + page, undefined, { signal })
    if (!result.next || result.next >= before) return result
    before = result.next
  }
}

export function AssistantPreview({ item, items, file, media, initialPage, docked, choose, close, folder, actions }: {
  actions?: Omit<EvidenceAccess, 'load'>
  folder?: FolderPreview
  initialPage?: number
  media?: { id: string; name: string }
  item?: Artifact; items: Artifact[]; file?: WorkingFile | { name: string; image: Blob }; docked: boolean; choose: (id: string) => void; close: () => void
}) {
  return <Suspense fallback={<Skeleton className="min-h-0 flex-1" aria-label="打开预览" />}>
    {folder ? <FilePreview key={folderUrl(folder.entry)} path={folder.entry.path} url={folderUrl(folder.entry)}
      previousUrl={folder.previous && folderUrl(folder.previous) + '&preview=1'} docked={docked} close={close} />
      : media ? <FilePreview key={media.id + String(initialPage)} initialPage={initialPage} path={media.name} url={'/api/personal-assistant?media=' + encodeURIComponent(media.id)} docked={docked} close={close} />
      : item ? <FilePreview key={item.series} evidence={{ ...actions, load: signal => readSources(resource(item.id), signal) }} path={item.name} url={resource(item.id)} docked={docked} close={close}
      versions={itemVersions(item,items)} selected={item.id} choose={choose} />
      : file && <LocalPreview key={file.name} file={file} docked={docked} close={close} />}
  </Suspense>
}

export function itemVersions(item: Artifact, items: Artifact[]) {
  return items.filter(i => i.series === item.series).sort((a,b) => a.version - b.version)
    .map(({ id, version }) => ({ id, version, previewUrl: resource(id) + '&preview=1' }))
}
