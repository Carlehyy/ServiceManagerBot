import { EmployeeCatalogContext, useEmployeeCatalog } from './useEmployeeCatalog'
import { hasUnread } from './employeeInbox'
import { island, islandActivity } from '@/lib/island'
import './employee.css'
import { Frame } from '@/components/reui/frame'
import { canViewConfig, EmployeeConfig } from './EmployeeConfig'
import { EmployeeRail } from './EmployeeRail'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Badge } from '@/components/reui/badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs'
import { api } from '@/lib/api'
import { DIGITAL_EMPLOYEE_PATH, type DigitalEmployeeConversation } from './digitalEmployeeApi'
import { splitAttachments, withAttachments } from './employeeAttachments'
import { EmployeeFiles } from './EmployeeFiles'
import { cn } from '@/lib/utils'
import { DeleteConversationDialog, RenameConversationDialog } from './ConversationDialogs'
import { ConversationView } from './DigitalEmployeeView'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { DigitalEmployeeSidebar, EmployeeHistory } from './EmployeeContacts'
import { employeeNoticeText, isConversationActive } from './digitalEmployeeFlow'
import { useEmployeeDrafts } from './useEmployeeDrafts'
import { useEmployeeStream } from './useEmployeeStream'
import { useEmployeeWorkspace } from './useEmployeeWorkspace'

type DialogTarget = { id: string; title: string } | null

/**
 * 数字员工：左侧助手、中间聊天、右侧会话记录。
 * 列表与选择在 useEmployeeWorkspace，消息流与各项操作在 useEmployeeStream；这里只负责把两边接到界面上。
 */
export function DigitalEmployeePage({ username }: { username: string }) {
  const workspace = useEmployeeWorkspace(username)
  const { drafts, draftsRef, updateDraft, updateDrafts } = useEmployeeDrafts(username)
  const stream = useEmployeeStream({ workspace, drafts, draftsRef, updateDrafts })
  const {
    agents, conversations, selection, selectedConversation, selectedAgent, selectedConversationId, mobileChatOpen, setMobileChatOpen,
    focusOnOpen, setFocusOnOpen, workspaceLoading, workspaceError, refreshError, reloadWorkspace, positions,
  } = workspace
  const { selectedConversationStatus } = stream

  useEffect(() => {
    if (!island) return
    window.dispatchEvent(new CustomEvent('island:status', { detail: islandActivity(agents, conversations) }))
    const unread = conversations.some(item => !item.archived && hasUnread(item, positions))
    window.dispatchEvent(new CustomEvent('island:unread', { detail: unread }))
  }, [agents, conversations, positions])

  const [fileRevision, refreshFiles] = useState(0)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-width: 72rem)').matches)
  useEffect(() => {
    const query = window.matchMedia('(min-width: 72rem)')
    const resize = () => { setWide(query.matches); setHistoryOpen(false) }
    query.addEventListener('change', resize)
    return () => query.removeEventListener('change', resize)
  }, [])
  const preference = async (id: string, patch: { pinned: boolean } | { archived: boolean } | { model: string }) => {
    try {
      const result = await api<{ conversation: DigitalEmployeeConversation }>('PATCH', DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(id), patch)
      workspace.saveConversation(result.conversation)
      toast.success('pinned' in patch ? (patch.pinned ? '会话已置顶' : '已取消置顶') : 'model' in patch ? '当前会话模型已更新' : patch.archived ? '会话已归档' : '会话已恢复')
    } catch (err) { toast.error(err instanceof Error ? err.message : '操作失败，请重试') }
  }
  const historyCount = conversations.filter(item => item.agentId === selectedAgent?.id && !item.archived).length
  const catalog = useEmployeeCatalog(selectedAgent)
  const configAgent = canViewConfig(selectedAgent) ? selectedAgent : undefined
  const history = <Frame dense variant="inverse" className="employee-tools-frame min-w-0 flex-1 overflow-hidden">
    <Tabs key={JSON.stringify([selectedAgent?.id, configAgent?.description])} defaultValue="history" className="employee-tools min-h-0 min-w-0 flex-1 gap-0 overflow-hidden">
      <TabsList className="mx-3 mt-3 w-auto shrink-0 self-stretch">
        <TabsTrigger value="history">会话记录<Badge variant="outline" className="tabular-nums">{historyCount}</Badge></TabsTrigger>
        {selectedAgent?.description !== 'OpenBot' && <TabsTrigger value="files" disabled={!selectedAgent || selectedAgent.shared}>工作空间</TabsTrigger>}
        {configAgent && <TabsTrigger value="config">助手配置</TabsTrigger>}
      </TabsList>
      <TabsContent value="history" className="employee-history flex min-h-0 flex-col">
        <EmployeeHistory agent={selectedAgent} conversations={conversations}
          selectedConversationId={selectedConversationId ?? ''} positions={positions}
          onPin={(id, pinned) => void preference(id, { pinned })}
          onRename={c => { setRenameError(null); setRenameTarget({ id: c.id, title: c.title }) }}
          onArchive={(id, archived) => void preference(id, { archived })}
          onSelectConversation={id => { setHistoryOpen(false); stream.selectConversation(id) }} />
      </TabsContent>
      <TabsContent value="files" className="employee-files flex min-h-0 flex-col">
        {selectedAgent && selectedAgent.description !== 'OpenBot' && <EmployeeFiles visible={!wide || !collapsed} revision={fileRevision} status={selectedConversationStatus} agent={selectedAgent} />}
      </TabsContent>
      {configAgent && <TabsContent value="config" className="flex min-h-0 flex-col">
        <EmployeeConfig agent={configAgent} />
      </TabsContent>}
    </Tabs>
  </Frame>

  const [renameTarget, setRenameTarget] = useState<DialogTarget>(null)
  const [renameBusy, setRenameBusy] = useState(false)
  const [renameError, setRenameError] = useState<string | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<DialogTarget>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const dialogBusy = renameBusy || deleteBusy
  const shownNoticeKeysRef = useRef(new Set<string>())

  useEffect(() => {
    for (const notice of stream.notices) {
      if (shownNoticeKeysRef.current.has(notice.key)) continue
      shownNoticeKeysRef.current.add(notice.key)
      toast(employeeNoticeText(notice), {
        action: {
          label: '查看',
          onClick: () => stream.selectConversation(notice.id),
        },
      })
      stream.dismissNotice(notice.key)
    }
  }, [stream.dismissNotice, stream.notices, stream.selectConversation])

  const capture = () => selectedConversation ? { id: selectedConversation.id, title: selectedConversation.title } : null
  const submitRename = async (title: string) => {
    if (!renameTarget) return '会话已不在列表里，请刷新后重试'
    setRenameBusy(true)
    try {
      const error = await stream.renameConversation(renameTarget.id, title)
      if (error) setRenameError(error)
      else {
        setRenameTarget(null)
        toast.success('会话已重命名')
      }
      return error
    } finally {
      setRenameBusy(false)
    }
  }
  const confirmDelete = async () => {
    if (!deleteTarget) return '会话已不在列表里，请刷新后重试'
    setDeleteBusy(true)
    try {
      const error = await stream.deleteConversation(deleteTarget.id)
      if (error) setDeleteError(error)
      else {
        setDeleteTarget(null)
        toast.success('会话已删除')
      }
      return error
    } finally {
      setDeleteBusy(false)
    }
  }

  return <EmployeeCatalogContext.Provider value={catalog}>
  <div className="employee-desk flex h-full min-h-0 min-w-0 flex-col bg-background">
    <h1 className="sr-only">数字员工</h1>
    {stream.operationError && <Alert variant="destructive" className="shrink-0"><AlertTitle>操作失败</AlertTitle><AlertDescription>{stream.operationError}</AlertDescription></Alert>}
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className={cn(mobileChatOpen ? 'hidden' : 'flex', 'h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-card lg:flex lg:w-[clamp(226px,18%,264px)] lg:shrink-0 lg:border-r lg:border-border')}>
        <DigitalEmployeeSidebar
          onCreateConversation={stream.createConversation}
          agents={agents}
          conversations={conversations}
          selectedAgentId={selection.agentId}
          loading={workspaceLoading}
          error={workspaceError}
          refreshError={refreshError}
          positions={positions}
          onRetry={reloadWorkspace}
          onSelectAgent={stream.selectAgent}
          onSelectConversation={stream.selectConversation}
        />
      </div>
      <div className={cn(mobileChatOpen ? 'flex' : 'hidden', 'h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background lg:flex')}>
        <ConversationView
          key={selectedConversationId ?? `agent:${selection.agentId}`}
          conversation={selectedConversation}
          agent={selectedAgent}
          positions={stream.conversationPositions}
          messages={stream.messages}
          hasOlder={stream.hasOlder}
          asks={stream.asks}
          askHistory={stream.askHistory}
          notice={stream.notice}
          continuations={stream.continuations}
          loading={(stream.messagesLoading || stream.displayedConversationId !== selectedConversationId) && !stream.messagesError}
          error={stream.messagesError}
          pollingError={stream.snapshotRefreshError ?? (selectedConversationStatus && isConversationActive(selectedConversationStatus) ? stream.pollingError : null)}
          runtimeError={stream.runtimeError}
          sendError={stream.sendError}
          draft={stream.draft}
          queue={stream.queue} onResumeQueue={stream.resumeQueue}
          sending={stream.sending}
          cancelling={stream.cancelling}
          creating={stream.creating}
          answeringAskId={stream.answeringAskId}
          askError={stream.askError}
          unreadMessageId={stream.unreadMessageId}
          focusOnOpen={focusOnOpen}
          mobileChatOpen={mobileChatOpen}
          managing={dialogBusy}
          onBack={() => { setMobileChatOpen(false); setFocusOnOpen(false) }}
          onHistory={() => wide ? setCollapsed(value => !value) : setHistoryOpen(true)}
          collapsed={!wide || collapsed}
          onRestore={() => { if (selectedConversationId) void preference(selectedConversationId, { archived: false }) }}
          onAttach={path => {
            refreshFiles(value => value + 1)
            updateDrafts(current => {
              const key = stream.currentDraftKey
              const draft = splitAttachments(current[key] ?? '')
              return { ...current, [key]: withAttachments(draft.text, [...draft.paths, path]) }
            })
          }}
          onModel={async model => {
            const id = selectedConversationId ?? (await stream.createConversation())?.id
            if (id) await preference(id, { model })
          }}
          onCreate={() => { void stream.createConversation() }}
          onRetryReply={(text: string) => { void stream.sendMessage(text) }}
          onCopyConversation={() => { void stream.copyConversation().then(result => toast(result === 'empty' ? '还没有可复制的对话' : result === 'failed' ? '复制失败，请手动选择文字' : '已复制整段对话')) }}
          onRename={() => { const target = capture(); if (!target) return; setRenameError(null); setRenameTarget(target) }}
          onDelete={() => { const target = capture(); if (!target) return; setDeleteError(null); setDeleteTarget(target) }}
          onRead={stream.markRead}
          onRetry={() => stream.requestSnapshot('retry')}
          onRetryPolling={stream.retryPolling}
          onDraftChange={(value: string) => updateDraft(stream.currentDraftKey, value)}
          onSend={() => { void stream.sendMessage() }}
          onQueue={stream.queueMessage}
          onEditQueued={item => void stream.removeQueued(item, true)}
          onRemoveQueued={item => void stream.removeQueued(item)}
          onCancel={() => { void stream.cancelConversation() }}
          onAnswerAsk={(ask, answers) => { void stream.answerAsk(ask, answers) }}
          onSuggestion={(text: string) => { void stream.sendMessage(text) }}
        />
      </div>
      {wide && <EmployeeRail collapsed={collapsed}>{history}</EmployeeRail>}
      {!wide && <Sheet open={historyOpen} onOpenChange={setHistoryOpen}>
        <SheetContent aria-describedby={undefined}>
          <SheetTitle className="sr-only">会话记录</SheetTitle>
          {history}
        </SheetContent>
      </Sheet>}
    </div>
    <RenameConversationDialog target={renameTarget} busy={renameBusy} error={renameError} onOpenChange={open => { if (!open) setRenameTarget(null) }} onSubmit={submitRename} />
    <DeleteConversationDialog target={deleteTarget} busy={deleteBusy} error={deleteError} onOpenChange={open => { if (!open) setDeleteTarget(null) }} onConfirm={confirmDelete} />
  </div>
  </EmployeeCatalogContext.Provider>
}
