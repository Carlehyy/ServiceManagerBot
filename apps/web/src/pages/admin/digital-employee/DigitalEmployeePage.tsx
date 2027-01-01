import { DeliveryContext, DeliveryPreview, useDeliveries } from './Deliveries'
import { PresenceContext } from './EmployeeAvatar'
import { EmployeeBranches } from './EmployeeBranches'
import { EmployeeSearch, type SearchTarget } from './EmployeeSearch'
import { EmployeeCatalogContext, useEmployeeCatalog } from './useEmployeeCatalog'
import { employeeAgentBlock } from './employeeRoster'
import { hasUnread } from './employeeInbox'
import { island, islandActivity } from '@/lib/island'
import './employee.css'
import { useIsMobile } from '@/hooks/use-mobile'
import { Frame } from '@/components/reui/frame'
import { Skeleton } from '@/components/ui/skeleton'
import { useEmployeeSettings } from './useEmployeeSettings'
import { Dialog, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Button } from '@/components/ui/button'
import { EmployeeColumns } from './EmployeeRail'
import type { NoticeTarget } from '../smart-routing/ChatNoticeSlot'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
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
import { ConversationView, type Collaboration } from './DigitalEmployeeView'
import { Sheet, SheetContent, SheetTitle } from '@/components/ui/sheet'
import { DigitalEmployeeSidebar, EmployeeHistory } from './EmployeeContacts'
import { employeeNoticeText, isConversationActive } from './digitalEmployeeFlow'
import { employeeDeliveryRevision } from './digitalEmployeeController'
import { useEmployeeDrafts } from './useEmployeeDrafts'
import { useEmployeeStream } from './useEmployeeStream'
import { useEmployeeWorkspace } from './useEmployeeWorkspace'

const EmployeeSettings = lazy(() => import('./EmployeeSettings').then(m => ({ default: m.EmployeeSettings })))

type DialogTarget = { id: string; title: string } | null

/**
 * 数字员工：左侧助手、中间聊天、右侧会话记录。
 * 列表与选择在 useEmployeeWorkspace，消息流与各项操作在 useEmployeeStream；这里只负责把两边接到界面上。
 */
export function DigitalEmployeePage({ username, noticeSlot }: { username: string; noticeSlot?: NoticeTarget }) {
  const workspace = useEmployeeWorkspace(username)
  const { drafts, draftsRef, updateDraft, updateDrafts } = useEmployeeDrafts(username)
  const stream = useEmployeeStream({ workspace, drafts, draftsRef, updateDrafts })
  const {
    agents, conversations, selection, selectedConversation, selectedAgent, selectedConversationId, mobileChatOpen, setMobileChatOpen,
    focusOnOpen, setFocusOnOpen, workspaceLoading, workspaceError, refreshError, reloadWorkspace, positions,
  } = workspace
  const { selectedConversationStatus } = stream
  const switching = stream.displayedConversationId !== selectedConversationId

  useEffect(() => {
    if (!island) return
    window.dispatchEvent(new CustomEvent('island:status', { detail: islandActivity(agents, conversations) }))
    const unread = conversations.some(item => !item.archived && hasUnread(item, positions))
    window.dispatchEvent(new CustomEvent('island:unread', { detail: unread }))
  }, [agents, conversations, positions])

  const [search, setSearch] = useState<{ initial: string; conversationId?: string }>()
  const [branches, setBranches] = useState(false)
  const [jump, setJump] = useState<SearchTarget>()
  const branching = useRef(false)
  const branch = async (messageId: string) => {
    if (!selectedConversationId || branching.current) return
    branching.current = true
    try {
      const { conversation } = await api<{ conversation: DigitalEmployeeConversation }>('POST',
        DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(selectedConversationId) + '/branch', { messageId })
      workspace.saveConversation(conversation)
      workspace.ensurePositions([conversation])
      if (workspace.selectionRef.current.conversationId === selectedConversationId) {
        stream.selectConversation(conversation.id)
        setJump(undefined)
      }
      reloadWorkspace()
      toast.success('已创建分支，原会话保持不变')
    } catch (err) { toast.error(err instanceof Error ? err.message : '创建分支失败') }
    finally { branching.current = false }
  }
  useEffect(() => { setJump(old => old?.conversationId === selectedConversationId ? old : undefined) }, [selectedConversationId])
  const [fileRevision, refreshFiles] = useState(0)
  const mobile = useIsMobile()
  const [historyOpen, setHistoryOpen] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia('(min-width: 72rem)').matches)
  useEffect(() => {
    const query = window.matchMedia('(min-width: 72rem)')
    const resize = () => { setWide(query.matches); setHistoryOpen(false) }
    query.addEventListener('change', resize)
    return () => query.removeEventListener('change', resize)
  }, [])
  // Poll only the active owner's small platform snapshot. Native reads stay on the Mac.
  const watchId = selectedAgent && ['codex', 'zcode', 'deepseek'].includes(selectedAgent.description ?? '') && selectedAgent.shared === false &&
    selectedAgent.enabled !== false && !selectedConversation?.archived
    ? selectedConversationId : undefined
  const [session, setSession] = useState<{ id: string; state?: string; collaboration?: Collaboration }>()
  const [syncVersion, setSyncVersion] = useState(0)
  const { refreshIfBehind } = stream
  const changeSync = async (enabled: boolean) => {
    if (!watchId || session?.id !== watchId || !session.collaboration) return
    try {
      await api('POST', DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(watchId) + '/collaboration',
        { enabled, revision: session.collaboration.revision })
      toast.success(enabled ? '已开启本会话同步' : '已停止同步，已有消息保留')
    } catch (err) { toast.error(err instanceof Error ? err.message : '同步设置未保存') }
    finally { setSyncVersion(v => v + 1) }
  }
  const { conversationsRef, saveConversation } = workspace
  useEffect(() => {
    setSession(previous => previous?.id === watchId && previous?.collaboration?.realtime
      ? { ...previous, collaboration: { ...previous.collaboration, live: undefined } } : undefined)
    if (!watchId) return
    const controller = new AbortController()
    let timer: number | undefined
    let running = false
    async function refresh() {
      if (running || document.hidden || controller.signal.aborted) return
      clearTimeout(timer)
      running = true
      let delay = 5000
      try {
        const result = await api<Pick<DigitalEmployeeConversation, 'settingsAt' | 'model' | 'thought'> & { watching: boolean; control?: string; collaboration?: Collaboration }>(
          'GET', DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(watchId!) + '/settings', undefined, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(6500)]) })
        if (controller.signal.aborted) return
        setSession({ id: watchId!, state: result.control, collaboration: result.collaboration })
        if (result.collaboration?.enabled && !isConversationActive(selectedConversationStatus ?? 'idle'))
          refreshIfBehind(watchId!, result.collaboration.eventId)
        const current = conversationsRef.current.find(item => item.id === watchId)
        if (current && (result.settingsAt ?? 0) > (current.settingsAt ?? 0)) {
          saveConversation({ ...current, settingsAt: result.settingsAt, model: result.model, thought: result.thought, usage: undefined })
        }
        delay = result.collaboration?.realtime ? result.control === 'ready' ? 850 : 450 : result.watching ? 850 : 8000
      } catch {
        if (!controller.signal.aborted) setSession(old => old?.state && old.state !== 'background'
          ? { id: old.id, state: 'checking' } : old)
      }
      finally {
        running = false
        if (!controller.signal.aborted) timer = window.setTimeout(refresh, delay)
      }
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('online', refresh)
    return () => {
      controller.abort()
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('online', refresh)
    }
  }, [watchId, conversationsRef, saveConversation, selectedConversationStatus, syncVersion, refreshIfBehind])

  const preference = async (id: string, patch: { pinned: boolean } | { archived: boolean } | { model: string; thought: string }) => {
    try {
      const result = await api<{ conversation: DigitalEmployeeConversation; sync?: string }>('PATCH', DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(id), patch)
      workspace.saveConversation(result.conversation)
      if (result.sync === 'newer') toast.info('已采用较新的会话设置')
      else if (result.sync === 'pending') toast.warning('网页设置已保存，正在等待桌面端会话同步')
      else if (result.sync === 'unavailable') toast.info('网页设置已保存，尚未连接桌面端的原会话')
      else if (result.sync === 'ready') toast.success('会话模型和思考深度已同步')
      else toast.success('pinned' in patch ? (patch.pinned ? '会话已置顶' : '已取消置顶') : 'model' in patch ? '会话模型设置已更新' : patch.archived ? '会话已归档' : '会话已恢复')
    } catch (err) { toast.error(err instanceof Error ? err.message : '操作失败，请重试') }
  }
  const agentHistory = conversations.filter(item => item.agentId === selectedAgent?.id)
  const archiveCount = agentHistory.filter(item => item.archived).length
  const historyCount = agentHistory.length - archiveCount
  const catalog = useEmployeeCatalog(selectedAgent, selectedConversation?.model)
  const configAgent = selectedAgent?.shared === false && selectedAgent.description !== 'OpenBot' ? selectedAgent : undefined
  const workspaceAgent = employeeAgentBlock(configAgent) === 'disabled' ? undefined : configAgent
  const [panel, setPanel] = useState<{ id: string; tab: string; archived?: boolean; focus?: { cid: string; path: string } }>({ id: '', tab: 'history' })
  const focus = panel.focus?.cid === selectedConversationId ? panel.focus : undefined
  const tab = panel.id !== selectedAgent?.id || (panel.tab === 'files' && !workspaceAgent) ||
    (panel.tab === 'config' && !configAgent) ? 'history' : panel.tab
  const settings = useEmployeeSettings(configAgent, tab === 'config', reloadWorkspace)
  const switchingDaemon = workspaceAgent?.daemonUpdate?.state === 'applying' || workspaceAgent?.daemonUpdate?.state === 'reconnecting'
  const deliveries = useDeliveries(workspaceAgent?.id, selectedConversationId || undefined,
    employeeDeliveryRevision(selectedConversation, stream.messages.at(-1)),
    workspaceAgent?.online !== false, switchingDaemon, selectedConversation?.cwd ?? workspaceAgent?.cwd, path => {
      if (!workspaceAgent || !selectedConversationId) return
      settings.leave(() => {
        setPanel({ id: workspaceAgent.id, tab: 'files', focus: { cid: selectedConversationId, path } })
        if (wide) setCollapsed(false)
        else setHistoryOpen(true)
      })
    })
  const navigate = (id: string | undefined, action: () => void) => {
    if (id === selectedAgent?.id) action()
    else settings.leave(() => { setPanel({ id: '', tab: 'history' }); action() })
  }
  const editAgent = (id: string) => navigate(id, () => {
    stream.selectAgent(id)
    setFocusOnOpen(false)
    setPanel({ id, tab: 'config' })
    if (wide) setCollapsed(false)
    else setHistoryOpen(true)
  })
  const showArchives = (id: string) => settings.leave(() => {
    if (id !== selectedAgent?.id) stream.selectAgent(id)
    setPanel({ id, tab: 'history', archived: true })
    if (wide) setCollapsed(false)
    else setHistoryOpen(true)
  })
  const [directory, setDirectory] = useState<{ id: string; path: string; error?: string }>()
  const chooseDirectory = (path: string) => {
    if (!workspaceAgent) return
    setDirectory({ id: workspaceAgent.id, path })
  }
  const openConversation = (id: string) => {
    const c = conversations.find(item => item.id === id)
    navigate(c?.agentId, () => {
      if (c?.manualUnread) void api<{ conversation: DigitalEmployeeConversation }>('PATCH', DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(id),
        { manualUnread: c.manualUnread }).then(result => workspace.saveConversation(result.conversation), reloadWorkspace)
      stream.selectConversation(id)
    })
  }
  const openFromNotice = useRef(openConversation)
  useEffect(() => { openFromNotice.current = openConversation })
  const history = <Frame dense variant="inverse" className="employee-tools-frame min-w-0 flex-1 overflow-hidden">
    {/* 继续编辑后焦点会回到刚点的标签，恢复焦点本身不能再次触发离开确认。 */}
    <Tabs key={JSON.stringify([selectedAgent?.id, configAgent?.description, !!workspaceAgent])} value={tab}
      activationMode={settings.dirty ? 'manual' : 'automatic'}
      onValueChange={next => settings.leave(() => setPanel({ id: selection.agentId, tab: next }))}
      className="employee-tools min-h-0 min-w-0 flex-1 gap-0 overflow-hidden">
      <TabsList className="mx-3 mt-3 w-auto shrink-0 self-stretch" onKeyDown={event => {
        // 标签已处理按键，避免浏览器再用同一次回车点击刚获得焦点的「继续编辑」。
        if (settings.dirty && (event.key === 'Enter' || event.key === ' ')) event.preventDefault()
      }}>
        <TabsTrigger value="history">会话记录<Badge variant="outline" className="tabular-nums">{historyCount}</Badge></TabsTrigger>
        {workspaceAgent && <TabsTrigger value="files">工作空间</TabsTrigger>}
        {configAgent && <TabsTrigger value="config">助手配置</TabsTrigger>}
      </TabsList>
      <TabsContent value="history" className="employee-history flex min-h-0 flex-col">
        <EmployeeHistory agent={selectedAgent} conversations={conversations}
          archived={panel.id === selectedAgent?.id && panel.archived}
          onBack={() => setPanel({ id: selection.agentId, tab: 'history' })}
          selectedConversationId={selectedConversationId ?? ''} positions={positions}
          onPin={(id, pinned) => void preference(id, { pinned })}
          onRename={c => { setRenameError(null); setRenameTarget({ id: c.id, title: c.title }) }}
          onArchive={(id, archived) => void preference(id, { archived })}
          onSelectConversation={id => { setHistoryOpen(false); openConversation(id) }} />
      </TabsContent>
      {workspaceAgent && <TabsContent value="files" className="employee-files flex min-h-0 flex-col">
        {workspaceAgent.online === false && !switchingDaemon
          ? <p className="p-3 text-sm text-muted-foreground">电脑离线，连接后可以浏览本机文件。</p>
          : <EmployeeFiles key={selectedConversationId ?? workspaceAgent.id} focus={focus}
            cwd={selectedConversation?.cwd ?? workspaceAgent.cwd} conversationId={selectedConversationId || undefined}
            choose={chooseDirectory} visible={!wide || !collapsed} revision={fileRevision} status={selectedConversationStatus} agent={workspaceAgent} />}
      </TabsContent>}
      {configAgent && <TabsContent value="config" className="flex min-h-0 flex-col">
        <Suspense fallback={<Skeleton role="status" aria-label="正在加载助手配置" className="h-48" />}>
          <EmployeeSettings key={configAgent.id} agent={configAgent} settings={settings}
            archiveCount={archiveCount}
            onArchives={() => showArchives(configAgent.id)} />
        </Suspense>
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
          onClick: () => openFromNotice.current(notice.id),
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
  <DeliveryContext.Provider value={deliveries}>
  <div className="employee-desk flex h-full min-h-0 min-w-0 flex-col bg-background">
    <h1 className="sr-only">数字员工</h1>
    {stream.operationError && <Alert variant="destructive" className="shrink-0"><AlertTitle>操作失败</AlertTitle><AlertDescription>{stream.operationError}</AlertDescription></Alert>}
    <PresenceContext.Provider value={workspaceLoading ? 'checking' : workspaceError || refreshError ? 'unknown' : null}>
    <EmployeeColumns mobileChatOpen={mobileChatOpen} collapsed={collapsed || !!deliveries?.preview} history={wide ? history : null}
      roster={
        <DigitalEmployeeSidebar
          onSearch={initial => setSearch({ initial })}
          onEditAgent={editAgent}
          onArchives={showArchives}
          onCreateConversation={id => navigate(id, () => { void stream.createConversation(id) })}
          agents={agents}
          conversations={conversations}
          selectedAgentId={selection.agentId}
          loading={workspaceLoading}
          error={workspaceError}
          refreshError={refreshError}
          positions={positions}
          onRetry={reloadWorkspace}
          onSelectAgent={id => navigate(id, () => stream.selectAgent(id))}
          onSelectConversation={openConversation}
        />
      }>
      <div className={cn(mobileChatOpen ? 'flex' : 'hidden', 'min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background lg:flex')}>
        <ConversationView
          collaboration={session && session.id === watchId ? session.collaboration : undefined}
          onSync={changeSync}
          control={session && session.id === watchId ? session.state : undefined}
          noticeSlot={noticeSlot}
          jump={jump?.conversationId === selectedConversationId ? jump : undefined}
          onBranch={branch}
          onLocate={id => { if (selectedConversationId) setJump({ id, conversationId: selectedConversationId }) }}
          onBranches={() => setBranches(true)}
          onSearch={selectedConversationId ? () => setSearch({ initial: '', conversationId: selectedConversationId }) : undefined}
          key={selectedConversationId ?? `agent:${selection.agentId}`}
          conversation={selectedConversation}
          agent={selectedAgent}
          positions={stream.conversationPositions}
          messages={switching ? [] : stream.messages}
          hasOlder={!switching && stream.hasOlder}
          asks={switching ? [] : stream.asks}
          askHistory={switching ? [] : stream.askHistory}
          notice={switching ? null : stream.notice}
          continuations={stream.continuations}
          loading={switching || (stream.messagesLoading && !stream.messagesError)}
          error={switching ? null : stream.messagesError}
          pollingError={stream.snapshotRefreshError ?? (selectedConversationStatus && isConversationActive(selectedConversationStatus) ? stream.pollingError : null)}
          runtimeError={stream.runtimeError}
          sendError={switching ? null : stream.sendError}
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
          mobileLayout={mobile && !island}
          managing={dialogBusy}
          onBack={() => { setMobileChatOpen(false); setFocusOnOpen(false) }}
          onHistory={() => {
            if (deliveries?.preview) { deliveries.show(); setCollapsed(false) }
            else if (wide) setCollapsed(value => !value)
            else setHistoryOpen(true)
          }}
          collapsed={!wide || collapsed || !!deliveries?.preview}
          onRestore={() => { if (selectedConversationId) void preference(selectedConversationId, { archived: false }) }}
          quickInputsFor={username}
          onAttach={path => {
            refreshFiles(value => value + 1)
            updateDrafts(current => {
              const key = stream.currentDraftKey
              const draft = splitAttachments(current[key] ?? '')
              return { ...current, [key]: withAttachments(draft.text, [...draft.paths, path]) }
            })
          }}
          onModel={async (model, thought) => {
            const id = selectedConversationId ?? (await stream.createConversation())?.id
            if (id) await preference(id, { model, thought })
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
          onCancel={turn => { void stream.cancelConversation(turn) }}
          onAnswerAsk={(ask, answers, action) => { void stream.answerAsk(ask, answers, action) }}
          onSuggestion={(text: string) => { void stream.sendMessage(text) }}
        />
      </div>
      {deliveries?.preview && <DeliveryPreview desk={deliveries} docked={wide}
        locate={id => setJump({ id, conversationId: deliveries.cid })} />}
    </EmployeeColumns>
    </PresenceContext.Provider>
    {settings.confirmation}
    {!wide && <Sheet open={historyOpen} onOpenChange={open => {
      if (open) setHistoryOpen(true)
      else settings.leave(() => { setHistoryOpen(false); setPanel({ id: '', tab: 'history' }) })
    }}>
      <SheetContent aria-describedby={undefined}>
        <SheetTitle className="sr-only">{tab === 'config' ? '助手配置' : tab === 'files' ? '工作空间' : '会话记录'}</SheetTitle>
        {history}
      </SheetContent>
    </Sheet>}
    {branches && selectedConversation && <EmployeeBranches all={conversations} current={selectedConversation} close={() => setBranches(false)}
      select={(conversationId, id) => {
        setBranches(false)
        openConversation(conversationId)
        setFocusOnOpen(false)
        setJump(id ? { id, conversationId } : undefined)
      }} />}
    {search && <EmployeeSearch {...search} agents={agents} close={() => setSearch(undefined)} jump={hit => {
      if (!conversations.some(c => c.id === hit.conversationId)) {
        reloadWorkspace()
        toast.info('会话列表正在同步，请再点一次')
        return
      }
      setSearch(undefined)
      setHistoryOpen(false)
      openConversation(hit.conversationId)
      setFocusOnOpen(false)
      setJump({ id: hit.id, conversationId: hit.conversationId })
    }} />}
    {directory && directory.id === workspaceAgent?.id && <Dialog open onOpenChange={open => { if (!open) setDirectory(undefined) }}>
      <DialogContent>
        <DialogHeader><DialogTitle>选择新会话的工作目录</DialogTitle>
          <DialogDescription>已有会话和附件仍保留在原目录。</DialogDescription></DialogHeader>
        <form className="flex flex-col gap-4" onSubmit={async e => {
          e.preventDefault()
          const cwd = directory.path.trim()
          if (!selectedConversationId && cwd !== workspaceAgent.cwd && splitAttachments(stream.draft).paths.length) {
            setDirectory({ ...directory, error: '草稿附件已上传到助手默认目录，请先发送或移除附件，再切换目录' })
            return
          }
          const result = await stream.createConversation(directory.id, cwd, error => setDirectory(current => current && { ...current, error }))
          if (result) { setDirectory(undefined); setHistoryOpen(false) }
        }}>
          <Field><FieldLabel htmlFor="session-directory">工作目录</FieldLabel>
            <Input id="session-directory" disabled={stream.creating} value={directory.path} maxLength={4096}
              onChange={e => setDirectory({ id: directory.id, path: e.target.value })} />
            {directory.error && <Alert variant="destructive"><AlertDescription>{directory.error}</AlertDescription></Alert>}
          </Field>
          <DialogFooter>
            <Button variant="ghost" type="button" onClick={() => setDirectory(undefined)}>取消</Button>
            <Button disabled={stream.creating || !directory.path.trim()}>新建会话</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>}
    <RenameConversationDialog target={renameTarget} busy={renameBusy} error={renameError} onOpenChange={open => { if (!open) setRenameTarget(null) }} onSubmit={submitRename} />
    <DeleteConversationDialog target={deleteTarget} busy={deleteBusy} error={deleteError} onOpenChange={open => { if (!open) setDeleteTarget(null) }} onConfirm={confirmDelete} />
  </div>
  </DeliveryContext.Provider>
  </EmployeeCatalogContext.Provider>
}
