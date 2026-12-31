import { FolderOpen, Save } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ArtifactCard } from '../file-preview/ArtifactCard'
import { folderUrl, leaf, textFile, type FolderEntry, type SaveSource } from './folder'

export type FolderTools = {
  preview: (item: FolderEntry) => void
  locate: (item: FolderEntry) => void
  revise?: (item: FolderEntry) => void
  saveAs?: (source: SaveSource) => void
}

export function SaveCopy({ source, save, busy }: { source: SaveSource; save: NonNullable<FolderTools['saveAs']>; busy: boolean }) {
  return <Button type="button" size="icon-sm" variant="ghost" aria-label={'另存到个人目录 ' + source.name}
    title="另存到个人目录" disabled={busy} onClick={() => save(source)}><Save /></Button>
}

export function FolderOutputs({ items, tools }: { items: FolderEntry[]; tools?: FolderTools }) {
  if (!tools) return <span className="text-xs text-muted-foreground">个人目录暂不可用</span>
  return <>{items.map(item => item.directory
    ? <Button key={item.version + item.path} type="button" size="sm" variant="outline" className="min-w-0 max-w-full self-start"
        title={item.path} onClick={() => tools.locate(item)}>
        <FolderOpen aria-hidden /><span className="truncate">{item.path || '个人目录'}</span>
      </Button>
    : <ArtifactCard key={item.version + item.path} path={item.path} size={item.size} preview={() => tools.preview(item)}
        download={folderUrl(item) + '&download=1'} actions={
          <Button type="button" variant="ghost" size="icon-sm" title="定位到目录" aria-label={'定位到目录 ' + leaf(item.path)}
            onClick={() => tools.locate(item)}><FolderOpen /></Button>
        }>
        <span className="min-w-0 wrap-anywhere">个人目录 / {item.path}</span>
        {tools.revise && textFile(item.path) && <Button type="button" size="xs" variant="outline"
          onClick={() => tools.revise?.(item)}>继续修订</Button>}
      </ArtifactCard>)}</>
}
