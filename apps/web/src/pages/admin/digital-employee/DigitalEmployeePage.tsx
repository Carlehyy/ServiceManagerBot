import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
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

  const [historyOpen, setHistoryOpen] = useState(false)
  const history = <EmployeeHistory agent={selectedAgent} conversations={conversations}
    selectedConversationId={selectedConversationId ?? ''} positions={positions}
    onSelectConversation={id => { setHistoryOpen(false); stream.selectConversation(id) }} />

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

  return <div className="flex h-full min-h-0 min-w-0 flex-col bg-background">
    <h1 className="sr-only">数字员工</h1>
    {stream.operationError && <Alert variant="destructive" className="shrink-0"><AlertTitle>操作失败</AlertTitle><AlertDescription>{stream.operationError}</AlertDescription></Alert>}
    <div className="flex min-h-0 min-w-0 flex-1">
      <div className={cn(mobileChatOpen ? 'hidden' : 'flex', 'h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-card lg:flex lg:w-[clamp(240px,23%,304px)] lg:shrink-0 lg:border-r lg:border-border')}>
        <DigitalEmployeeSidebar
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
          queuedText={stream.queuedText}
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
          onHistory={() => setHistoryOpen(true)}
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
          onEditQueued={() => { if (!stream.editQueued()) toast('输入框里还有没发出的内容，先发送或清空它再编辑') }}
          onRemoveQueued={() => stream.removeQueued()}
          onCancel={() => { void stream.cancelConversation() }}
          onAnswerAsk={(ask, answers) => { void stream.answerAsk(ask, answers) }}
          onSuggestion={(text: string) => { void stream.sendMessage(text) }}
        />
      </div>
      <aside aria-label="当前助手会话" className="hidden min-h-0 min-w-0 shrink-0 flex-col border-l bg-card xl:flex xl:w-[clamp(224px,21%,288px)]">
        {history}
      </aside>
      <Sheet open={historyOpen} onOpenChange={setHistoryOpen}>
        <SheetContent aria-describedby={undefined}>
          <SheetTitle className="sr-only">会话记录</SheetTitle>
          {history}
        </SheetContent>
      </Sheet>
    </div>
    <RenameConversationDialog target={renameTarget} busy={renameBusy} error={renameError} onOpenChange={open => { if (!open) setRenameTarget(null) }} onSubmit={submitRename} />
    <DeleteConversationDialog target={deleteTarget} busy={deleteBusy} error={deleteError} onOpenChange={open => { if (!open) setDeleteTarget(null) }} onConfirm={confirmDelete} />
  </div>
}
