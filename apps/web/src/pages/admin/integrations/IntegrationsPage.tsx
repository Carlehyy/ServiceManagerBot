import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PluginList } from './PluginList'
import { PageHead } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import {
  getXiaolubanIntegration, integrationErrorMessage, issueXiaolubanMcpKey,
  revokeXiaolubanMcpKey, saveXiaolubanToken, sendXiaolubanTest, disconnectXiaoluban,
  type XiaolubanIntegrationState, type XiaolubanIssuedKey, type XiaolubanMcpKey,
} from './integrationsApi'
import {
  IDLE_TEST_REQUEST, mcpKeyNameError, normalizeMcpKeyName, normalizeXiaolubanToken,
  resolveTestRequest, startTestRequest, xiaolubanRecipientError, xiaolubanTokenError,
  type IntegrationOperation, type IntegrationResultView, type TestRequestCycle,
} from './integrationsFlow'
import { IntegrationList, IntegrationsLoading } from './IntegrationList'
import { IntegrationPanel, McpSection, TestSection, TokenSection } from './IntegrationPanel'
import {
  ConnectionConfirmDialog, OneTimeMcpKeyDialog, RevokeMcpKeyDialog, TestConfirmDialog,
  type ConnectionConfirmation,
} from './IntegrationDialogs'

interface LoadState {
  data: XiaolubanIntegrationState | null
  loaded: boolean
  status: 'loading' | 'ready' | 'error'
  error: string
}

const INITIAL_LOAD: LoadState = { data: null, loaded: false, status: 'loading', error: '' }

export function IntegrationsPage() {
  const [pluginOwner, setPluginOwner] = useState<string>()
  const [pluginRefresh, setPluginRefresh] = useState(0)
  const [tab, setTab] = useState('plugins')
  useEffect(() => {
    const controller = new AbortController()
    api<{username:string}>('GET','/api/personal-assistant',undefined,{signal:controller.signal})
      .then(info => { if (!controller.signal.aborted) setPluginOwner(info.username) })
      .catch(() => { if (!controller.signal.aborted) setPluginOwner('') })
    return () => controller.abort()
  }, [])
  const [loadState, setLoadState] = useState<LoadState>(INITIAL_LOAD)
  const [refreshing, setRefreshing] = useState(true)
  const [pending, setPending] = useState<IntegrationOperation>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  const [token, setToken] = useState('')
  const [tokenError, setTokenError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [connectionConfirmation, setConnectionConfirmation] = useState<ConnectionConfirmation>(null)
  const [testOpen, setTestOpen] = useState(false)
  const [testRecipient, setTestRecipient] = useState('')
  const [testNotice, setTestNotice] = useState<IntegrationResultView | null>(null)
  const [testCycle, setTestCycle] = useState<TestRequestCycle>(IDLE_TEST_REQUEST)
  const [keyName, setKeyName] = useState('')
  const [keyNameError, setKeyNameError] = useState('')
  const [issueError, setIssueError] = useState('')
  const [issuedKey, setIssuedKey] = useState<XiaolubanIssuedKey | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<XiaolubanMcpKey | null>(null)

  const mounted = useRef(false)
  const operationEpoch = useRef(0)
  const loadRequest = useRef(0)
  const loadAbort = useRef<AbortController | null>(null)
  const mutationLock = useRef(false)
  const testCycleRef = useRef<TestRequestCycle>(IDLE_TEST_REQUEST)
  /** 打开配置弹窗的那一行按钮：关闭弹窗后焦点回到它。 */
  const panelTrigger = useRef<HTMLButtonElement | null>(null)

  const updateTestCycle = (next: TestRequestCycle) => {
    testCycleRef.current = next
    setTestCycle(next)
  }

  const invalidateLoad = useCallback(() => {
    loadRequest.current += 1
    loadAbort.current?.abort()
    loadAbort.current = null
  }, [])

  const load = useCallback(async () => {
    if (!mounted.current) return
    const request = ++loadRequest.current
    loadAbort.current?.abort()
    const controller = new AbortController()
    loadAbort.current = controller
    setRefreshing(true)
    setLoadState(current => ({ ...current, status: current.loaded ? 'ready' : 'loading', error: '' }))
    try {
      const result = await getXiaolubanIntegration(controller.signal)
      if (!mounted.current || request !== loadRequest.current) return
      setLoadState({ data: result, loaded: true, status: 'ready', error: '' })
    } catch (error) {
      if (!mounted.current || request !== loadRequest.current) return
      const message = integrationErrorMessage(error, '无法加载外部集成配置，请稍后重试')
      setLoadState(current => ({
        ...current,
        status: current.loaded ? 'ready' : 'error',
        error: current.loaded ? `刷新失败：${message}` : message,
      }))
    } finally {
      if (mounted.current && request === loadRequest.current) {
        loadAbort.current = null
        setRefreshing(false)
      }
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void load()

    // 明文只留在当前交互周期。隐藏页面或身份失效后，旧响应不得恢复敏感状态。
    const destroySensitiveState = () => {
      operationEpoch.current += 1
      invalidateLoad()
      mutationLock.current = false
      testCycleRef.current = IDLE_TEST_REQUEST
      panelTrigger.current = null
      setPanelOpen(false)
      setToken('')
      setTokenError('')
      setSaveError('')
      setConnectionConfirmation(null)
      setTestOpen(false)
      setTestRecipient('')
      setTestNotice(null)
      setTestCycle(IDLE_TEST_REQUEST)
      setKeyName('')
      setKeyNameError('')
      setIssueError('')
      setIssuedKey(null)
      setRevokeTarget(null)
      setPending(null)
      setRefreshing(false)
    }
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted && mounted.current) void load()
    }
    window.addEventListener('pagehide', destroySensitiveState)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('smbot:unauthorized', destroySensitiveState)
    return () => {
      mounted.current = false
      operationEpoch.current += 1
      invalidateLoad()
      window.removeEventListener('pagehide', destroySensitiveState)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('smbot:unauthorized', destroySensitiveState)
    }
  }, [invalidateLoad, load])

  const beginMutation = (operation: Exclude<IntegrationOperation, null>): number | null => {
    if (!mounted.current || mutationLock.current) return null
    mutationLock.current = true
    invalidateLoad()
    setRefreshing(false)
    setPending(operation)
    return operationEpoch.current
  }

  const endMutation = (epoch: number) => {
    if (epoch !== operationEpoch.current) return
    mutationLock.current = false
    if (mounted.current) setPending(null)
  }

  const applyState = (data: XiaolubanIntegrationState) => {
    setLoadState({ data, loaded: true, status: 'ready', error: '' })
  }

  const persistToken = async () => {
    const normalized = normalizeXiaolubanToken(token)
    const epoch = beginMutation('save')
    if (epoch === null) return
    setSaveError('')
    try {
      const result = await saveXiaolubanToken(normalized)
      if (!mounted.current || epoch !== operationEpoch.current) return
      applyState(result)
      setToken('')
      setTokenError('')
      setConnectionConfirmation(null)
      toast.success(connectionConfirmation === 'replace' ? 'Token 已更换，旧 MCP 密钥已失效' : 'Token 已保存')
    } catch (error) {
      if (mounted.current && epoch === operationEpoch.current) {
        setSaveError(integrationErrorMessage(error, 'Token 保存失败，请稍后重试'))
      }
    } finally {
      endMutation(epoch)
    }
  }

  const requestSave = () => {
    const problem = xiaolubanTokenError(token)
    setTokenError(problem)
    setSaveError('')
    if (problem || !loadState.data) return
    if (loadState.data.connection.configured) {
      setConnectionConfirmation('replace')
      return
    }
    void persistToken()
  }

  const changeConnectionConfirmation = (open: boolean) => {
    if (!open && (pending === 'save' || pending === 'disconnect')) return
    if (!open) {
      setConnectionConfirmation(null)
      setSaveError('')
    }
  }

  const disconnect = async () => {
    const epoch = beginMutation('disconnect')
    if (epoch === null) return
    setSaveError('')
    try {
      const result = await disconnectXiaoluban()
      if (!mounted.current || epoch !== operationEpoch.current) return
      applyState(result)
      setToken('')
      setConnectionConfirmation(null)
      // 断开会清除旧连接及其密钥，旧测试的未知周期也随之终止，不能污染后续新连接。
      updateTestCycle(IDLE_TEST_REQUEST)
      setTestNotice(null)
      setTestOpen(false)
      toast.success('已断开小鲁班，相关 MCP 密钥已失效')
    } catch (error) {
      if (mounted.current && epoch === operationEpoch.current) {
        setSaveError(integrationErrorMessage(error, '断开失败，请稍后重试'))
      }
    } finally {
      endMutation(epoch)
    }
  }

  const confirmConnection = async () => {
    if (connectionConfirmation === 'replace') await persistToken()
    else if (connectionConfirmation === 'disconnect') await disconnect()
  }

  const runTest = async () => {
    const data = loadState.data
    if (!data || mutationLock.current) return
    const recipient = testRecipient.trim()
    if (xiaolubanRecipientError(recipient)) return
    const isNewRequest = testCycleRef.current.status === 'idle'
    if (isNewRequest
      && (!data.connection.configured || !data.upstreamReady || !recipient || !data.testMessage.trim())) return

    const started = startTestRequest(testCycleRef.current, () => crypto.randomUUID())
    if (!started.started) return
    const epoch = beginMutation('test')
    if (epoch === null) return
    updateTestCycle(started.cycle)
    // 查询沿用上次的提示：清掉它会把正被键盘聚焦的「查询结果」按钮一并卸载，焦点掉回页面顶部。
    if (isNewRequest) setTestNotice(null)
    try {
      const resolution = await resolveTestRequest(
        started.cycle,
        requestId => sendXiaolubanTest(requestId, recipient),
        () => mounted.current && epoch === operationEpoch.current,
      )
      if (resolution.ignored || !resolution.notice) return
      updateTestCycle(resolution.cycle)
      setTestNotice(resolution.notice)
      setTestOpen(false)
      // 明确结论后刷新最近结果；unknown 与网络异常都不自动再次调用测试接口。
      if (resolution.result && resolution.result.outcome !== 'unknown') void load()
    } finally {
      endMutation(epoch)
    }
  }

  const openTest = () => {
    if (mutationLock.current || testCycleRef.current.status !== 'idle') return
    // 默认收件人为本人工号（服务端按登录账号给出），打开后可编辑成他人。
    setTestRecipient(loadState.data?.recipient ?? '')
    setTestOpen(true)
  }

  const changeTestOpen = (open: boolean) => {
    if (!open && pending === 'test') return
    setTestOpen(open)
  }

  const openPanel = (trigger: HTMLButtonElement) => {
    panelTrigger.current = trigger
    setPanelOpen(true)
  }

  /** 关闭面板即丢弃输入中的凭据与密钥名称；已签发的一次性明文仍只由它的弹窗负责清除。 */
  const changePanelOpen = (open: boolean) => {
    if (!open) setPluginRefresh(v => v + 1)
    setPanelOpen(open)
    if (open) return
    setToken('')
    setTokenError('')
    setSaveError('')
    setKeyName('')
    setKeyNameError('')
    setIssueError('')
  }

  const issueKey = async () => {
    if (!loadState.data?.connection.configured) {
      setIssueError('请先保存小鲁班 Token，再签发 MCP 密钥')
      return
    }
    const problem = mcpKeyNameError(keyName)
    setKeyNameError(problem)
    setIssueError('')
    if (problem) return
    const epoch = beginMutation('issue')
    if (epoch === null) return
    try {
      const result = await issueXiaolubanMcpKey(normalizeMcpKeyName(keyName))
      if (!mounted.current || epoch !== operationEpoch.current) return
      setLoadState(current => current.data
        ? { ...current, data: { ...current.data, keys: [...current.data.keys, result.key] } }
        : current)
      setIssuedKey(result)
      setKeyName('')
      setKeyNameError('')
      toast.success('MCP 密钥已签发，请立即复制一次性明文')
    } catch (error) {
      if (mounted.current && epoch === operationEpoch.current) {
        setIssueError(integrationErrorMessage(error, '密钥签发失败，请稍后重试'))
      }
    } finally {
      endMutation(epoch)
    }
  }

  const changeRevokeOpen = (open: boolean) => {
    if (!open && pending === 'revoke') return
    if (!open) {
      setRevokeTarget(null)
      setIssueError('')
    }
  }

  const revokeKey = async () => {
    const target = revokeTarget
    if (!target) return
    const epoch = beginMutation('revoke')
    if (epoch === null) return
    setIssueError('')
    try {
      await revokeXiaolubanMcpKey(target.id)
      if (!mounted.current || epoch !== operationEpoch.current) return
      setLoadState(current => current.data
        ? { ...current, data: { ...current.data, keys: current.data.keys.filter(key => key.id !== target.id) } }
        : current)
      setRevokeTarget(null)
      toast.success('MCP 密钥已撤销')
    } catch (error) {
      if (mounted.current && epoch === operationEpoch.current) {
        setIssueError(integrationErrorMessage(error, '密钥撤销失败，请稍后重试'))
      }
    } finally {
      endMutation(epoch)
    }
  }

  const data = loadState.data
  const configured = data?.connection.configured ?? false

  const connections = <>
    {loadState.loaded && loadState.error && <Alert variant="destructive">
      <AlertTitle>配置刷新失败</AlertTitle>
      <AlertDescription>{loadState.error}</AlertDescription>
      <AlertAction><Button type="button" variant="outline" size="sm" disabled={refreshing || pending !== null} onClick={() => void load()}>
        {refreshing && <Spinner data-icon="inline-start" />}重试
      </Button></AlertAction>
    </Alert>}
    {!loadState.loaded && loadState.status === 'loading' && <IntegrationsLoading />}
    {!loadState.loaded && loadState.status === 'error' && <Alert variant="destructive">
      <AlertTitle>外部集成加载失败</AlertTitle>
      <AlertDescription>{loadState.error}</AlertDescription>
      <AlertAction><Button type="button" variant="outline" size="sm" disabled={refreshing} onClick={() => void load()}>
        {refreshing && <Spinner data-icon="inline-start" />}重试
      </Button></AlertAction>
    </Alert>}

    {data && <IntegrationList configured={configured} onManage={openPanel} />}
  </>

  return <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-4">
    <PageHead title="外部集成" desc="管理本人的插件和连接，仅当前账号可用。" right={
      <Button type="button" variant="outline" disabled={refreshing || pending !== null} onClick={() => { setPluginRefresh(v => v + 1); void load() }}>
        {refreshing ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" aria-hidden />}刷新
      </Button>
    } />

    {pluginOwner === undefined ? <Skeleton className="min-h-32" role="status" aria-label="正在加载外部集成" /> : pluginOwner ? <WorkspaceTabs value={tab} onValueChange={setTab} className="gap-4">
      <TabsList aria-label="外部集成" className="w-full sm:w-fit">
        <TabsTrigger value="plugins">我的插件</TabsTrigger>
        <TabsTrigger value="connections">我的连接</TabsTrigger>
      </TabsList>
      <TabsContent value="connections">{connections}</TabsContent>
      <TabsContent value="plugins">
        <PluginList key={pluginRefresh} username={pluginOwner} onConnect={trigger => {
          if (data) openPanel(trigger)
          else setTab('connections')
        }}/>
      </TabsContent>
    </WorkspaceTabs> : connections}

    {data && <IntegrationPanel
      open={panelOpen}
      configured={configured}
      returnFocusTo={() => panelTrigger.current}
      onOpenChange={changePanelOpen}
    >
      <TokenSection
        configured={configured}
        token={token}
        tokenError={tokenError}
        saveError={saveError}
        pending={pending}
        onTokenChange={value => { setToken(value); setTokenError(''); setSaveError('') }}
        onSave={requestSave}
        onDisconnect={() => { setSaveError(''); setConnectionConfirmation('disconnect') }}
      />
      <TestSection
        configured={configured}
        upstreamReady={data.upstreamReady}
        lastResult={data.connection.lastResult}
        testStatus={testCycle.status}
        testNotice={testNotice}
        pending={pending}
        onTest={openTest}
        onQuery={() => void runTest()}
      />
      <McpSection
        data={data}
        name={keyName}
        nameError={keyNameError}
        issueError={issueError}
        pending={pending}
        revokingId={pending === 'revoke' ? revokeTarget?.id ?? null : null}
        onNameChange={value => { setKeyName(value); setKeyNameError(''); setIssueError('') }}
        onIssue={() => void issueKey()}
        onRevoke={key => { setIssueError(''); setRevokeTarget(key) }}
      />
    </IntegrationPanel>}

    <ConnectionConfirmDialog
      action={connectionConfirmation}
      busy={pending === 'save' || pending === 'disconnect'}
      error={saveError}
      returnFocusTo={() => document.getElementById('xiaoluban-token')}
      onOpenChange={changeConnectionConfirmation}
      onConfirm={confirmConnection}
    />
    <TestConfirmDialog
      open={testOpen}
      busy={pending === 'test'}
      recipient={testRecipient}
      recipientError={testRecipient.trim() ? xiaolubanRecipientError(testRecipient) : ''}
      message={data?.testMessage ?? ''}
      onRecipientChange={setTestRecipient}
      onCloseAutoFocus={event => {
        // 结果未确认时「测试发送」被禁用、接不住焦点：交给紧接着要点的「查询结果」。
        const query = document.getElementById('xiaoluban-test-query')
        if (query) { event.preventDefault(); query.focus({ preventScroll: true }) }
      }}
      onOpenChange={changeTestOpen}
      onConfirm={runTest}
    />
    <RevokeMcpKeyDialog
      target={revokeTarget}
      busy={pending === 'revoke'}
      error={issueError}
      returnFocusTo={() => document.getElementById('mcp-key-name')}
      onOpenChange={changeRevokeOpen}
      onConfirm={revokeKey}
    />
    {issuedKey && <OneTimeMcpKeyDialog key={issuedKey.key.id} credential={issuedKey} onClose={() => setIssuedKey(null)} />}
  </div>
}
