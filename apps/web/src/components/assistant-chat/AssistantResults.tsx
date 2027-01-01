import { useMemo } from 'react'
import { api } from '@/lib/api'
import type { Space } from '../personal-assistant'
import type { Conversation } from '../assistant-conversation'
import type { AssistantMessage } from '../assistant-context'
import { resource, type Artifact } from '../assistant-artifacts'
import Results, { figureEntry, usePages, type Result } from '../results/Results'
import { figures } from '../results/blocks'
import { folderUrl, leaf, type FolderEntry } from './folder'
import { mediaUrl } from './AssistantFiles'

type Page = { index: number; messages: AssistantMessage[] }
type Props = {
  username: string; space: Space; room?: Conversation; docked: boolean; close: () => void
  locate: (index: number, page?: Page) => void
  preview: (target: { id?: string; media?: string; folder?: { entry:FolderEntry } }) => void
  ask?: (title: string, report?: Artifact) => void
}

function extract(page: Page) {
  return page.messages.map((message,index) => {
    const previous = page.messages[index-1]
    const question = previous?.role === 'user' ? previous.text : undefined
    const block = message.role === 'assistant' && message.content?.version === 1 && Array.isArray(message.content.blocks)
      ? message.content.blocks.find(b => b?.type === 'file') : undefined
    const data = message.role === 'assistant' && !message.duplicateArtifact && (!block || block.id)
      ? figures(message.text,question) : []
    return { index, message, artifact:block?.id, data }
  }).reverse()
}

export default function AssistantResults({ space, room, username, docked, close, locate, preview, ask }: Props) {
  const { pages, ...status } = usePages<Page>(room?.pages ? String(room.pages) : '', async (cursor,signal) => {
    const index = Number(cursor)
    const { messages } = await api<{ messages: AssistantMessage[] }>('POST','/api/personal-assistant',
      { action:'page', username, revision:space.revision, room:room!.id, index }, { signal })
    return { items:[{index,messages}], next:index > 1 ? String(index-1) : undefined }
  })
  const history = useMemo(() => room ? [{index:0,messages:room.messages}, ...pages].map(page => ({
    page, entries:extract(page),
  })) : [],[room,pages])
  const files = new Map(space.artifacts?.map(item => [item.id,item]))
  const media = new Map(space.media?.map(item => [item.id,item]))
  const items: Result[] = []
  for (const { page,entries } of history) for (const { index,message,artifact,data } of entries) {
    const key = page.index + '-' + index + '-'
    const origin = () => locate(index,page.index ? page : undefined)
    const add = (id: string, entry: Omit<Result,'locate'|'key'|'ask'>, report?: Artifact) => {
      items.push({ ...entry, key:key+id, locate:origin, ask:ask && (() => ask(entry.title,report)) })
    }
    const file = artifact && files.get(artifact)
    if (file) add('file', {
      title:file.name, kind:file.report ? '报告' : '文件', detail:'第 ' + file.version + ' 版 · 个人工作文件',
      preview:() => preview({ id:file.id }), download:resource(file.id)+'&download=1',
    }, file.report ? file : undefined)
    for (const id of new Set(message.attachments)) {
      const item = media.get(id)
      if (item) add(id,{ title:item.name, kind:'文件', detail:'消息附件',
        preview:() => preview({media:id}), download:mediaUrl(id)+'&download=1' })
    }
    if (space.folders) message.folderFiles?.forEach((entry,i) => {
      if (!entry.directory) add('path'+i,{ title:leaf(entry.path), kind:'文件', detail:'个人目录 / '+entry.path,
        preview:() => preview({folder:{entry}}), download:folderUrl(entry)+'&download=1' })
    })
    data.forEach((f,i) => add('figure'+i,figureEntry(f)))
  }
  return <Results {...status} items={items} docked={docked} close={close} />
}
