/**
 * 成员知识库页的展示部件（无状态）：
 * - LibrariesFrame：知识库列表（Frame stack 的第一层），私人库在首位并带设置口令 / 解锁入口。
 * - LibraryFrame：选中的知识库（第二层），页头放可见范围说明与操作，正文是检索与资料两个面板。
 * 三态都由各数据区自己负责：骨架、就地错误加重试、空态。
 */
import type { ReactNode } from 'react'
import { Download, FileUp, KeyRound, Library, Lock, LockOpen, Search, SearchX, Trash2, Upload } from 'lucide-react'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import type { KnowledgeDocument, KnowledgeLibrary, KnowledgeSearchResult } from './memberApi'
import {
  documentStatusView, documentRemoveEntry, formatBytes, KNOWLEDGE_DOCUMENT_LIMIT,
  KNOWLEDGE_FILE_MAX_LABEL, KNOWLEDGE_FILE_TYPE_LABEL, KNOWLEDGE_SEARCH_MAX, libraryAccessLabel,
  libraryEntry, libraryKindLabel, libraryScopeText, type LibraryRowModel, type MemberOperation,
} from './memberFlow'

const Dash = () => <span aria-hidden="true" className="text-xs text-muted-foreground">—</span>

/** 重试按钮：只在这次重试本身进行中时转圈；因别的操作被禁用时保持静止。 */
function RetryButton({ disabled, spinning = false, onClick }: { disabled?: boolean; spinning?: boolean; onClick: () => void }) {
  return <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onClick}>
    {spinning && <Spinner data-icon="inline-start" />}重试
  </Button>
}

// ---------- 知识库列表 ----------

export interface LibrariesFrameProps {
  rows: LibraryRowModel[]
  loading: boolean
  /** 首载失败的原因：没有数据时整块只剩这条提示与重试。 */
  loadError: string
  /** 已有数据但刷新失败的原因：显示为区块里的一条提示，旧列表保留。 */
  refreshError: string
  refreshing: boolean
  busy: boolean
  onRetry: () => void
  onUse: (library: KnowledgeLibrary) => void
  onOpen: () => void
  onUnlock: () => void
}

export function LibrariesFrame({ rows, loading, loadError, refreshError, refreshing, busy, onRetry, onUse, onOpen, onUnlock }: LibrariesFrameProps) {
  return <Frame>
    <FrameHeader>
      <div className="flex min-w-0 flex-col gap-0.5">
        <FrameTitle id="knowledge-libraries-heading" role="heading" aria-level={2} tabIndex={-1}>知识库</FrameTitle>
        <FrameDescription>选择要使用的知识库；私人库只有你自己可见</FrameDescription>
      </div>
    </FrameHeader>
    {refreshError && <FramePanel>
      <Alert variant="destructive">
        <AlertTitle>知识库列表刷新失败</AlertTitle>
        <AlertDescription>{refreshError}</AlertDescription>
        <AlertAction><RetryButton disabled={refreshing || busy} spinning={refreshing} onClick={onRetry} /></AlertAction>
      </Alert>
    </FramePanel>}
    <FramePanel>
      {loading
        ? <LibrariesSkeleton />
        : loadError
          ? <Alert variant="destructive">
              <AlertTitle>知识库加载失败</AlertTitle>
              <AlertDescription>{loadError}</AlertDescription>
              <AlertAction><RetryButton disabled={refreshing} spinning={refreshing} onClick={onRetry} /></AlertAction>
            </Alert>
          : <>
              <div className="hidden lg:block"><LibraryTable rows={rows} busy={busy} onUse={onUse} onOpen={onOpen} onUnlock={onUnlock} /></div>
              <LibraryList rows={rows} busy={busy} onUse={onUse} onOpen={onOpen} onUnlock={onUnlock} />
            </>}
    </FramePanel>
  </Frame>
}

/** 宽屏一行，窄屏把名称放在首行，与列表布局一致。 */
function LibrariesSkeleton() {
  return <div role="status" aria-live="polite" className="flex flex-col gap-4">
    <span className="sr-only">正在加载知识库</span>
    {[0, 1, 2].map(row => <div key={row} aria-hidden="true" className="flex flex-wrap items-center gap-x-4 gap-y-2 lg:flex-nowrap">
      <Skeleton className="h-4 w-full lg:flex-1" />
      <Skeleton className="h-5 w-12" />
      <Skeleton className="h-4 w-12" />
      <Skeleton className="h-5 w-14" />
      <Skeleton className="h-7 w-14" />
    </div>)}
  </div>
}

function libraryRowAction(row: LibraryRowModel, busy: boolean, handlers: Pick<LibrariesFrameProps, 'onUse' | 'onOpen' | 'onUnlock'>): ReactNode {
  const library = row.library
  switch (row.action) {
    case 'current':
      return <Badge variant="primary-light">使用中</Badge>
    case 'open':
      return <Button type="button" size="sm" disabled={busy} data-knowledge-entry={libraryEntry('open')} onClick={handlers.onOpen}>设置口令</Button>
    case 'unlock':
      return <Button type="button" size="sm" disabled={busy} data-knowledge-entry={libraryEntry('unlock')} onClick={handlers.onUnlock}>
        <LockOpen data-icon="inline-start" aria-hidden />解锁
      </Button>
    case 'select':
      return library
        ? <Button type="button" variant="ghost" size="sm" disabled={busy} aria-label={`使用：${row.name}`} onClick={() => handlers.onUse(library)}>使用</Button>
        : <Dash />
    default:
      return <Dash />
  }
}

type LibraryRowsProps = Pick<LibrariesFrameProps, 'rows' | 'busy' | 'onUse' | 'onOpen' | 'onUnlock'>

/** 窄屏把类型、权限和操作放回所属条目，不需要在表格里横向找按钮。 */
function LibraryList({ rows, busy, onUse, onOpen, onUnlock }: LibraryRowsProps) {
  return <ul role="list" aria-label="知识库列表" className="min-w-0 divide-y divide-border lg:hidden">
    {rows.map(row => <li key={row.key} aria-current={row.action === 'current' ? 'true' : undefined}
      className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 wrap-anywhere text-sm font-medium">{row.name}</span>
        {row.action !== 'none' && libraryRowAction(row, busy, { onUse, onOpen, onUnlock })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="outline">{libraryKindLabel(row.kind)}</Badge>
        {row.canManage !== null && <span className="text-xs text-muted-foreground">{libraryAccessLabel(row.canManage)}</span>}
        {row.state && <Badge variant={row.state.variant}>{row.state.label}</Badge>}
      </div>
      {row.description && <p className="wrap-anywhere text-xs text-muted-foreground">{row.description}</p>}
    </li>)}
  </ul>
}

function LibraryTable({ rows, busy, onUse, onOpen, onUnlock }: LibraryRowsProps) {
  return <Table className="min-w-[560px]">
    <TableCaption className="sr-only">知识库列表</TableCaption>
    <TableHeader><TableRow>
      <TableHead>名称</TableHead>
      <TableHead>类型</TableHead>
      <TableHead>我的权限</TableHead>
      <TableHead>状态</TableHead>
      <TableHead className="text-right">操作</TableHead>
    </TableRow></TableHeader>
    <TableBody>
      {rows.map(row => {
        const current = row.action === 'current'
        return <TableRow key={row.key} data-state={current ? 'selected' : undefined} aria-current={current ? 'true' : undefined}>
          <TableCell className="max-w-sm whitespace-normal break-words">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium">{row.name}</span>
              {row.description && <span className="text-xs text-muted-foreground">{row.description}</span>}
            </div>
          </TableCell>
          <TableCell><Badge variant="outline">{libraryKindLabel(row.kind)}</Badge></TableCell>
          <TableCell>{row.canManage === null ? <Dash /> : libraryAccessLabel(row.canManage)}</TableCell>
          {/* 状态徽章在列表里逐行重复：已解锁、已锁定、待设置口令都用中性色，只有暂不可用需要被看见。 */}
          <TableCell>{row.state ? <Badge variant={row.state.variant}>{row.state.label}</Badge> : <Dash />}</TableCell>
          <TableCell className="text-right">{libraryRowAction(row, busy, { onUse, onOpen, onUnlock })}</TableCell>
        </TableRow>
      })}
    </TableBody>
  </Table>
}

// ---------- 选中的知识库 ----------

export interface LibraryFrameProps {
  library: KnowledgeLibrary | null
  /** 私人库已解锁时的到期时刻（epoch 毫秒）。 */
  expiresAt?: number
  busy: boolean
  pending: MemberOperation
  /** 上传入口不可用的原因（例如已达上限）；空串表示可以上传。 */
  uploadBlocked: boolean
  operationError: string
  onLock: () => void
  onChangePassphrase: () => void
  onUpload: () => void
  children?: ReactNode
}

export function LibraryFrame({ library, expiresAt, busy, pending, uploadBlocked, operationError, onLock, onChangePassphrase, onUpload, children }: LibraryFrameProps) {
  const isPrivate = library?.kind === 'private'
  return <Frame>
    <FrameHeader>
      <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {/* 两种状态下保持同一个元素：对话框关闭后交还的焦点不会因为切换库而丢掉。 */}
            <FrameTitle id="knowledge-library-heading" role="heading" aria-level={2} tabIndex={-1} className="min-w-0 wrap-anywhere">{library?.name ?? '知识库内容'}</FrameTitle>
            {library && <>
              <Badge variant="outline">{libraryKindLabel(library.kind)}</Badge>
              <Badge variant="outline">{libraryAccessLabel(library.canManage)}</Badge>
            </>}
          </div>
          <FrameDescription>{library
            ? libraryScopeText(library, expiresAt)
            : '在上方选择知识库后，可以检索片段、下载原文；可维护的库还能上传和删除资料。'}</FrameDescription>
        </div>
        {library && <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
          {isPrivate && <>
            <Button type="button" variant="outline" disabled={busy} data-knowledge-entry={libraryEntry('change')} onClick={onChangePassphrase}>
              <KeyRound data-icon="inline-start" aria-hidden />修改口令
            </Button>
            <Button type="button" variant="outline" disabled={busy} onClick={onLock}>
              {pending === 'lock' ? <Spinner data-icon="inline-start" /> : <Lock data-icon="inline-start" aria-hidden />}
              {pending === 'lock' ? '正在锁定…' : '锁定'}
            </Button>
          </>}
          {library.canManage && <Button type="button" disabled={busy || uploadBlocked} onClick={onUpload}>
            {pending === 'upload' ? <Spinner data-icon="inline-start" /> : <Upload data-icon="inline-start" aria-hidden />}
            {pending === 'upload' ? '正在上传…' : '上传资料'}
          </Button>}
        </div>}
      </div>
    </FrameHeader>
    {operationError && <FramePanel>
      <Alert variant="destructive">
        <AlertTitle>操作失败</AlertTitle>
        <AlertDescription>{operationError}</AlertDescription>
      </Alert>
    </FramePanel>}
    {library
      ? children
      : <FramePanel>
          <EmptyState icon={<Library aria-hidden />} title="选择一个知识库" desc="私人库需要先设置口令或解锁；共享库由平台管理员授权后出现在这里。" />
        </FramePanel>}
  </Frame>
}

// ---------- 检索 ----------

export type SearchOutcome =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'empty' }
  | { status: 'ready'; results: KnowledgeSearchResult[] }

export interface SearchPanelProps {
  query: string
  outcome: SearchOutcome
  busy: boolean
  downloadingId: string | null
  onQueryChange: (value: string) => void
  onSearch: () => void
  onRetry: () => void
  onDownload: (result: KnowledgeSearchResult) => void
}

export function SearchPanel({ query, outcome, busy, downloadingId, onQueryChange, onSearch, onRetry, onDownload }: SearchPanelProps) {
  return <FramePanel>
    <section aria-labelledby="knowledge-search-title" className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h3 id="knowledge-search-title" className="text-sm font-medium">检索</h3>
        <p id="knowledge-search-help" className="text-xs text-muted-foreground">在已解析完成的资料里查找相关片段，结果按出处列出</p>
      </div>
      <form noValidate className="flex flex-col gap-2 sm:flex-row" onSubmit={event => { event.preventDefault(); onSearch() }}>
        <InputGroup className="min-w-0 sm:flex-1">
          <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
          <InputGroupInput
            id="knowledge-search-query"
            value={query}
            maxLength={KNOWLEDGE_SEARCH_MAX}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="输入关键词或问题"
            aria-label="检索关键词"
            aria-describedby="knowledge-search-help"
            onChange={event => onQueryChange(event.target.value)}
          />
        </InputGroup>
        <Button type="submit" variant="outline" className="sm:shrink-0" disabled={busy || outcome.status === 'loading' || !query.trim()}>
          {outcome.status === 'loading' && <Spinner data-icon="inline-start" />}
          {outcome.status === 'loading' ? '正在检索…' : '搜索'}
        </Button>
      </form>
      <SearchResults outcome={outcome} busy={busy} downloadingId={downloadingId} onRetry={onRetry} onDownload={onDownload} />
    </section>
  </FramePanel>
}

function SearchResults({ outcome, busy, downloadingId, onRetry, onDownload }: Pick<SearchPanelProps, 'outcome' | 'busy' | 'downloadingId' | 'onRetry' | 'onDownload'>) {
  if (outcome.status === 'loading') {
    return <div role="status" aria-live="polite" className="flex flex-col gap-4">
      <span className="sr-only">正在检索</span>
      {[0, 1, 2].map(item => <div key={item} aria-hidden="true" className="flex flex-col gap-2">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
        <Skeleton className="h-3 w-40 max-w-full" />
      </div>)}
    </div>
  }
  if (outcome.status === 'error') {
    return <Alert variant="destructive">
      <AlertTitle>检索失败</AlertTitle>
      <AlertDescription>{outcome.message}</AlertDescription>
      <AlertAction><RetryButton disabled={busy} onClick={onRetry} /></AlertAction>
    </Alert>
  }
  if (outcome.status === 'idle') {
    return <p role="status" aria-live="polite" className="text-xs text-muted-foreground">输入关键词后回车，或点「搜索」</p>
  }
  if (outcome.status === 'empty' || outcome.results.length === 0) {
    return <EmptyState icon={<SearchX aria-hidden />} title="没有找到相关内容" desc="换个关键词试试；资料要解析完成后才能被检索到。" />
  }
  return <div className="flex flex-col gap-3">
    <p role="status" aria-live="polite" className="text-xs text-muted-foreground tabular-nums">找到 {outcome.results.length} 条相关片段</p>
    <ul aria-label="检索结果" className="divide-y">
      {/* 片段与资料名一律按纯文本显示：上游返回的内容不作为标记解析。 */}
      {outcome.results.map((result, index) => {
        const downloading = downloadingId === result.documentId
        return <li key={`${result.documentId}:${index}`} className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0">
          <p className="max-w-3xl text-sm break-words whitespace-pre-wrap">{result.excerpt || '（无摘要）'}</p>
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 text-xs text-muted-foreground break-all">出处：{result.documentName || '（未命名资料）'}</span>
            <Button type="button" variant="ghost" size="sm" disabled={busy || downloadingId !== null} aria-label={`下载原文：${result.documentName}`} onClick={() => onDownload(result)}>
              {downloading ? <Spinner data-icon="inline-start" /> : <Download data-icon="inline-start" aria-hidden />}下载原文
            </Button>
          </div>
        </li>
      })}
    </ul>
  </div>
}

// ---------- 资料 ----------

export type DocumentsOutcome =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | {
    status: 'ready'
    documents: KnowledgeDocument[]
    refreshing: boolean
    /** 刷新失败的原因：已有列表时只提示、不清空。 */
    error: string
    /** 进度长时间没有变化，自动刷新已停下，等用户手动刷新。 */
    stalled: boolean
  }

export interface DocumentsPanelProps {
  outcome: DocumentsOutcome
  canManage: boolean
  busy: boolean
  downloadingId: string | null
  removingId: string | null
  onUpload: () => void
  onRetry: () => void
  onDownload: (document: KnowledgeDocument) => void
  onRemove: (document: KnowledgeDocument) => void
}

export function DocumentsPanel({ outcome, canManage, busy, downloadingId, removingId, onUpload, onRetry, onDownload, onRemove }: DocumentsPanelProps) {
  const count = outcome.status === 'ready' ? outcome.documents.length : null
  const limitHint = count !== null && count >= KNOWLEDGE_DOCUMENT_LIMIT
    ? `已达上限 ${KNOWLEDGE_DOCUMENT_LIMIT} 份，暂时不能上传`
    : null
  return <FramePanel>
    <section aria-labelledby="knowledge-documents-title" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h3 id="knowledge-documents-title" tabIndex={-1} className="text-sm font-medium">资料</h3>
          <p id="knowledge-documents-help" className="text-xs text-muted-foreground">
            {limitHint ?? (canManage
              ? `支持 ${KNOWLEDGE_FILE_TYPE_LABEL}，单个不超过 ${KNOWLEDGE_FILE_MAX_LABEL}，每个知识库最多 ${KNOWLEDGE_DOCUMENT_LIMIT} 份`
              : '可以下载原文；上传和删除由维护者负责')}
          </p>
        </div>
        {count !== null && <span className="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
          {outcome.status === 'ready' && outcome.refreshing && <Spinner data-icon="inline-start" />}
          {count} / {KNOWLEDGE_DOCUMENT_LIMIT}
        </span>}
      </div>
      <DocumentsBody outcome={outcome} canManage={canManage} busy={busy} downloadingId={downloadingId} removingId={removingId}
        onUpload={onUpload} onRetry={onRetry} onDownload={onDownload} onRemove={onRemove} />
    </section>
  </FramePanel>
}

function DocumentsBody({ outcome, onUpload, onRetry, ...actions }: DocumentsPanelProps) {
  const { canManage, busy } = actions
  if (outcome.status === 'loading') {
    return <div role="status" aria-live="polite" className="flex flex-col gap-4">
      <span className="sr-only">正在加载资料</span>
      {[0, 1, 2].map(row => <div key={row} aria-hidden="true" className="flex flex-wrap items-center gap-x-4 gap-y-2 lg:flex-nowrap">
        <Skeleton className="h-4 w-full lg:flex-1" />
        <Skeleton className="h-4 w-14" />
        <Skeleton className="h-5 w-14" />
        <Skeleton className="h-7 w-28" />
      </div>)}
    </div>
  }
  if (outcome.status === 'error') {
    return <Alert variant="destructive">
      <AlertTitle>资料加载失败</AlertTitle>
      <AlertDescription>{outcome.message}</AlertDescription>
      <AlertAction><RetryButton disabled={busy} onClick={onRetry} /></AlertAction>
    </Alert>
  }
  const documents = outcome.documents
  if (documents.length === 0) {
    return <EmptyState
      icon={<FileUp aria-hidden />}
      title="还没有资料"
      desc={canManage
        ? `上传 ${KNOWLEDGE_FILE_TYPE_LABEL} 文件，单个不超过 ${KNOWLEDGE_FILE_MAX_LABEL}；解析完成后才能被检索到。`
        : '维护者上传资料后，会出现在这里。'}
      action={canManage
        ? <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onUpload}>
            <Upload data-icon="inline-start" aria-hidden />上传资料
          </Button>
        : undefined}
    />
  }
  return <div className="flex flex-col gap-3">
    {(outcome.error || outcome.stalled) && <Alert variant="destructive">
      <AlertTitle>{outcome.error ? '进度刷新失败' : '解析进度长时间没有更新'}</AlertTitle>
      <AlertDescription>{outcome.error || '自动刷新已暂停，资料仍可下载；稍后可点「重试」继续查看进度。'}</AlertDescription>
      <AlertAction><RetryButton disabled={busy || outcome.refreshing} spinning={outcome.refreshing} onClick={onRetry} /></AlertAction>
    </Alert>}
    <div className="hidden lg:block">
      <Table className="min-w-[520px]">
        <TableCaption className="sr-only">资料列表</TableCaption>
        <TableHeader><TableRow>
          <TableHead>名称</TableHead>
          <TableHead>大小</TableHead>
          <TableHead>状态</TableHead>
          <TableHead className="text-right">操作</TableHead>
        </TableRow></TableHeader>
        <TableBody>
          {documents.map(item => <TableRow key={item.id} data-document-id={item.id}>
            <TableCell className="max-w-md whitespace-normal break-words font-medium">{item.name}</TableCell>
            <TableCell className="text-muted-foreground tabular-nums">{formatBytes(item.size)}</TableCell>
            <TableCell><DocumentStatus item={item} /></TableCell>
            <TableCell className="text-right">
              <span className="flex justify-end gap-2"><DocumentActions item={item} {...actions} /></span>
            </TableCell>
          </TableRow>)}
        </TableBody>
      </Table>
    </div>
    <ul role="list" aria-label="资料列表" className="min-w-0 divide-y divide-border lg:hidden">
      {documents.map(item => <li key={item.id} data-document-id={item.id} className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0">
        <span className="wrap-anywhere text-sm font-medium">{item.name}</span>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <DocumentStatus item={item} />
            <span className="text-xs text-muted-foreground tabular-nums">{formatBytes(item.size)}</span>
          </div>
          <div className="flex flex-wrap items-center gap-2"><DocumentActions item={item} {...actions} /></div>
        </div>
      </li>)}
    </ul>
  </div>
}

function DocumentStatus({ item }: { item: KnowledgeDocument }) {
  const view = documentStatusView(item.status)
  return <Badge variant={view.variant}>{view.label}</Badge>
}

/** 两种布局共用一套限制，窄屏不会多出读者无权使用的按钮。 */
function DocumentActions({ item, canManage, busy, downloadingId, removingId, onDownload, onRemove }:
  Pick<DocumentsPanelProps, 'canManage' | 'busy' | 'downloadingId' | 'removingId' | 'onDownload' | 'onRemove'> & { item: KnowledgeDocument }) {
  const deleting = item.status === 'deleting'
  return <>
    <Button type="button" variant="ghost" size="sm" disabled={busy || deleting || downloadingId !== null || !documentStatusView(item.status).downloadable}
      aria-label={`下载：${item.name}`} onClick={() => onDownload(item)}>
      {downloadingId === item.id ? <Spinner data-icon="inline-start" /> : <Download data-icon="inline-start" aria-hidden />}下载
    </Button>
    {canManage && <Button type="button" variant="ghost" size="sm" disabled={busy || deleting}
      className="text-destructive hover:text-destructive" aria-label={`删除：${item.name}`}
      data-knowledge-entry={documentRemoveEntry(item.id)} onClick={() => onRemove(item)}>
      {removingId === item.id ? <Spinner data-icon="inline-start" /> : <Trash2 data-icon="inline-start" aria-hidden />}删除
    </Button>}
  </>
}
