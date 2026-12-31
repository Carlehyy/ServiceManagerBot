import type { FolderCall, FolderEntry, FolderResponse, FolderTarget } from '../../../../smbot/src/personal-assistant/folder-contract'
import { api, ApiError } from '@/lib/api'
import type { PageText } from './documentSelection'

export type { FolderEntry }
export type FolderSession = { username: string; readOnly: boolean }
export type FolderSelection = { entry: FolderEntry; pages?: PageText[] }
export type FolderLocation = { tab: 'files' | 'folder' | 'bin'; path: string; locate?: string; version?: string }
export type FolderPreview = { entry: FolderEntry; previous?: FolderEntry }
export type SaveSource = { source: 'media' | 'file' | 'artifact'; id: string; name: string }
export type FolderAction =
  | { op: 'mkdir' | 'create' | 'upload'; path: string }
  | { op: 'saveAs'; path: string; source: SaveSource }
  | { op: 'edit' | 'move' | 'copy' | 'rename' | 'trash' | 'restore'; item: FolderEntry }
  | { op: 'revert'; item: FolderEntry; previous: FolderEntry }

const endpoint = '/api/personal-assistant/folders'
export const leaf = (path: string) => path.split('/').at(-1)!
export const parent = (path: string) => path.split('/').slice(0, -1).join('/')
export const child = (path: string, name: string) => path ? path + '/' + name : name
export const textFile = (name: string) => /\.(txt|csv|tsv|json|md)$/i.test(name)
export const pagedFile = (name: string) => /\.(pdf|docx|xlsx|pptx)$/i.test(name)
export const target = ({ path, version }: FolderEntry): FolderTarget => ({ path, version })
export const folderUrl = (entry: FolderEntry) => endpoint + '?' + new URLSearchParams(target(entry))
export const forTurn = ({ entry, pages }: FolderSelection) => ({
  folder: target(entry),
  folderPages: !entry.directory && pagedFile(entry.path) && pages?.length ? pages : undefined,
})

export function folderRequest({ username, readOnly }: FolderSession, call: FolderCall, signal?: AbortSignal) {
  if ('requestId' in call && readOnly) throw new ApiError('临时只读已开启，无法修改个人目录', 403)
  return api<FolderResponse>('POST', endpoint, { username, readOnly, ...call }, { signal })
}

export function folderError(error: unknown) {
  return error instanceof ApiError ? error.message : '连接中断，请刷新核对结果后再试'
}

export function folderCommand(action: FolderAction, requestId: string, value: string, text: string): FolderCall {
  const { op } = action
  switch (op) {
    case 'saveAs': return { op, requestId, path: value, source: action.source.source, id: action.source.id }
    case 'create': return { op, requestId, path: child(action.path, value), text }
    case 'mkdir': return { op, requestId, path: child(action.path, value) }
    case 'upload': return { op, requestId, path: child(action.path, value), data: text }
    case 'edit': return { op, requestId, ...target(action.item), text }
    case 'rename': return { op: 'move', requestId, ...target(action.item), destination: child(parent(action.item.path), value) }
    case 'copy': case 'move': return { op, requestId, ...target(action.item), destination: value }
    case 'revert': return { op, requestId, ...target(action.item), previous: action.previous.version }
    case 'trash': case 'restore': return { op, requestId, ...target(action.item) }
  }
}
