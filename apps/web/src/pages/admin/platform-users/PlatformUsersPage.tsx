import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw, Search, UserPlus } from 'lucide-react'
import { toast } from 'sonner'
import { EmptyState, PageHead } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@/components/ui/input-group'
import { Skeleton } from '@/components/ui/skeleton'
import { AddPlatformUserDialog } from './AddPlatformUserDialog'
import { OneTimePasswordDialog, type OneTimeCredential } from './OneTimePasswordDialog'
import {
  createPlatformUser, listPlatformUsers, managedAccounts, platformUserErrorMessage, resetPlatformUserPassword, setPlatformUserEnabled,
  type CreatePlatformUserInput, type PlatformAccount,
} from './platformUsersApi'
import { filterAccounts, PlatformUsersTable, type AccountActionPending } from './PlatformUsersTable'
import { ResetPlatformUserPasswordDialog } from './ResetPlatformUserPasswordDialog'
import { SetPlatformUserEnabledDialog } from './SetPlatformUserEnabledDialog'

export type { PlatformAccount } from './platformUsersApi'

type ListState = {
  users: PlatformAccount[]
  loaded: boolean
  status: 'loading' | 'ready' | 'error'
  error: string
}

const INITIAL_LIST: ListState = { users: [], loaded: false, status: 'loading', error: '' }

export function PlatformUsersPage({ currentUsername = '' }: { currentUsername?: string }) {
  const [list, setList] = useState<ListState>(INITIAL_LIST)
  const [query, setQuery] = useState('')
  const [listBusy, setListBusy] = useState(true)
  const [credential, setCredential] = useState<OneTimeCredential | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [createBusy, setCreateBusy] = useState(false)
  const [createError, setCreateError] = useState('')
  const [resetTarget, setResetTarget] = useState<PlatformAccount | null>(null)
  const [resetBusy, setResetBusy] = useState(false)
  const [resetError, setResetError] = useState('')
  const [enabledTarget, setEnabledTarget] = useState<PlatformAccount | null>(null)
  const [enabledBusy, setEnabledBusy] = useState(false)
  const [enabledError, setEnabledError] = useState('')
  const mounted = useRef(false)
  const listRequest = useRef(0)
  const createLock = useRef(false)
  const resetLock = useRef(false)
  const enabledLock = useRef(false)
  const operationEpoch = useRef(0)

  const loadUsers = useCallback(async (successNotice?: string) => {
    const request = ++listRequest.current
    setListBusy(true)
    setList(current => ({ ...current, status: current.loaded ? 'ready' : 'loading', error: '' }))
    try {
      const result = await listPlatformUsers()
      if (!mounted.current || request !== listRequest.current) return
      setList({ users: result.users, loaded: true, status: 'ready', error: '' })
    } catch (error) {
      if (!mounted.current || request !== listRequest.current) return
      const message = platformUserErrorMessage(error, '无法加载用户列表，请稍后重试')
      setList(current => ({
        ...current,
        status: current.loaded ? 'ready' : 'error',
        error: successNotice
          ? `${successNotice}，但列表刷新失败：${message}`
          : current.loaded ? `列表刷新失败：${message}` : message,
      }))
    } finally {
      if (mounted.current && request === listRequest.current) setListBusy(false)
    }
  }, [])

  useEffect(() => {
    mounted.current = true
    void loadUsers()

    // 页面进入往返缓存或登录失效时也立即销毁明文；未完成的签发响应不得重新显示。
    const destroySensitiveState = () => {
      operationEpoch.current += 1
      setQuery('')
      setCredential(null)
      setAddOpen(false)
      setResetTarget(null)
      setEnabledTarget(null)
      setCreateError('')
      setResetError('')
      setEnabledError('')
      setCreateBusy(false)
      setResetBusy(false)
      setEnabledBusy(false)
      createLock.current = false
      resetLock.current = false
      enabledLock.current = false
    }
    window.addEventListener('pagehide', destroySensitiveState)
    window.addEventListener('smbot:unauthorized', destroySensitiveState)
    return () => {
      mounted.current = false
      operationEpoch.current += 1
      listRequest.current += 1
      window.removeEventListener('pagehide', destroySensitiveState)
      window.removeEventListener('smbot:unauthorized', destroySensitiveState)
    }
  }, [loadUsers])

  const openCreate = () => {
    if (createLock.current || resetLock.current || enabledLock.current) return
    setCreateError('')
    setAddOpen(true)
  }

  const changeAddOpen = (open: boolean) => {
    if (!open && createLock.current) return
    setAddOpen(open)
    if (!open) setCreateError('')
  }

  const create = async (input: CreatePlatformUserInput) => {
    // 同步锁先于首个 await，覆盖 React 尚未刷新 disabled 时的重复点击 / 回车。
    if (createLock.current || !mounted.current) return
    createLock.current = true
    const epoch = operationEpoch.current
    setCreateBusy(true)
    setCreateError('')
    try {
      const result = await createPlatformUser(input)
      if (!mounted.current || epoch !== operationEpoch.current) return
      // 先保留当次明文，再刷新列表；刷新结果永不清空或覆盖这份凭据。
      setQuery('')
      setCredential({ action: 'create', user: result.user, initialPassword: result.initialPassword })
      setAddOpen(false)
      toast.success('用户创建成功，请复制一次性初始密码')
      void loadUsers('用户已创建')
    } catch (error) {
      if (mounted.current && epoch === operationEpoch.current) {
        setCreateError(platformUserErrorMessage(error, '添加用户失败，请稍后重试'))
      }
    } finally {
      // 旧代次请求不得释放 pagehide 后新请求的同步锁或修改其忙碌状态。
      if (epoch === operationEpoch.current) {
        createLock.current = false
        if (mounted.current) setCreateBusy(false)
      }
    }
  }

  const requestReset = (account: PlatformAccount) => {
    if (resetLock.current || createLock.current || enabledLock.current) return
    setResetError('')
    setResetTarget(account)
  }

  const changeResetOpen = (open: boolean) => {
    if (!open && resetLock.current) return
    if (!open) {
      setResetTarget(null)
      setResetError('')
    }
  }

  const reset = async (account: PlatformAccount) => {
    if (resetLock.current || !mounted.current) return
    resetLock.current = true
    const epoch = operationEpoch.current
    setResetBusy(true)
    setResetError('')
    try {
      const result = await resetPlatformUserPassword(account.id)
      if (!mounted.current || epoch !== operationEpoch.current) return
      setCredential({ action: 'reset', user: result.user, initialPassword: result.initialPassword })
      setResetTarget(null)
      toast.success('密码重置成功，请复制一次性新密码')
      void loadUsers('密码已重置')
    } catch (error) {
      if (mounted.current && epoch === operationEpoch.current) {
        setResetError(platformUserErrorMessage(error, '重置密码失败，请稍后重试'))
      }
    } finally {
      if (epoch === operationEpoch.current) {
        resetLock.current = false
        if (mounted.current) setResetBusy(false)
      }
    }
  }

  const requestToggleEnabled = (account: PlatformAccount) => {
    if (enabledLock.current || resetLock.current || createLock.current) return
    setEnabledError('')
    setEnabledTarget(account)
  }

  const changeEnabledOpen = (open: boolean) => {
    if (!open && enabledLock.current) return
    if (!open) {
      setEnabledTarget(null)
      setEnabledError('')
    }
  }

  const toggleEnabled = async (account: PlatformAccount) => {
    if (enabledLock.current || !mounted.current) return
    enabledLock.current = true
    const epoch = operationEpoch.current
    setEnabledBusy(true)
    setEnabledError('')
    const enabling = !account.enabled
    try {
      // 请求体只带目标状态：确认弹窗里的账号是打开时的快照，不随列表刷新变化。
      await setPlatformUserEnabled(account.id, enabling)
      if (!mounted.current || epoch !== operationEpoch.current) return
      setEnabledTarget(null)
      toast.success(enabling ? '账号已启用' : '账号已停用，其登录会话已失效')
      void loadUsers(enabling ? '账号已启用' : '账号已停用')
    } catch (error) {
      if (mounted.current && epoch === operationEpoch.current) {
        setEnabledError(platformUserErrorMessage(error, enabling ? '启用失败，请稍后重试' : '停用失败，请稍后重试'))
      }
    } finally {
      if (epoch === operationEpoch.current) {
        enabledLock.current = false
        if (mounted.current) setEnabledBusy(false)
      }
    }
  }

  // 任一行内操作进行中都锁住全部操作入口，避免同一账号被并发重置与停用。
  const pending: AccountActionPending | null = resetBusy && resetTarget
    ? { kind: 'reset', id: resetTarget.id }
    : enabledBusy && enabledTarget
      ? { kind: enabledTarget.enabled ? 'disable' : 'enable', id: enabledTarget.id }
      : null
  const actionsLocked = createBusy || resetBusy || enabledBusy
  // 这一页只列管理员添加的成员：保留账号 admin 不占一行（服务端同样不返回它）。
  const users = managedAccounts(list.users)
  const visible = filterAccounts(users, query)

  return <div className="flex flex-col gap-4">
    <PageHead title="用户管理" desc="管理平台登录账号：开通、启用状态与密码重置。" right={
      <Button type="button" variant="outline" disabled={listBusy} onClick={() => void loadUsers()}>
        {listBusy ? <Spinner data-icon="inline-start" /> : <RefreshCw data-icon="inline-start" />}刷新
      </Button>
    } />

    <Frame spacing="default">
      <FrameHeader className="gap-3">
        <div className="flex min-w-0 flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <FrameTitle role="heading" aria-level={2}>平台账号</FrameTitle>
              {list.loaded && <Badge variant="outline">{query.trim() ? `${visible.length} / ` : null}{users.length} 个账号</Badge>}
            </div>
            <FrameDescription>这里仅管理平台登录资格，不改变 WeLink 权限策略。</FrameDescription>
          </div>
          <Button type="button" size="sm" disabled={actionsLocked} onClick={openCreate}>
            <UserPlus data-icon="inline-start" />添加用户
          </Button>
        </div>
        {users.length > 0 && <InputGroup className="sm:max-w-sm">
          <InputGroupAddon><Search aria-hidden /></InputGroupAddon>
          <InputGroupInput type="search" aria-label="搜索平台账号" placeholder="搜索工号、姓名或邮箱"
            value={query} onChange={event => setQuery(event.target.value)} />
        </InputGroup>}
      </FrameHeader>

      {list.loaded && list.error && <FramePanel>
        <Alert variant="destructive">
          <AlertTitle>账号操作与列表状态</AlertTitle>
          <AlertDescription>{list.error}</AlertDescription>
          <AlertAction><Button type="button" variant="outline" size="sm" disabled={listBusy} onClick={() => void loadUsers()}>
            {listBusy && <Spinner data-icon="inline-start" />}重试
          </Button></AlertAction>
        </Alert>
      </FramePanel>}
      {!list.loaded && list.status === 'loading' && <FramePanel>
        <div className="flex flex-col gap-3" role="status" aria-live="polite">
          <span className="sr-only">正在加载用户列表…</span>
          <Skeleton className="h-10 w-full" />
          {[0, 1, 2, 3].map(row => <Skeleton key={row} className="h-12 w-full" />)}
        </div>
      </FramePanel>}
      {!list.loaded && list.status === 'error' && <FramePanel>
        <Alert variant="destructive">
          <AlertTitle>用户列表加载失败</AlertTitle>
          <AlertDescription>{list.error}</AlertDescription>
          <AlertAction><Button type="button" variant="outline" size="sm" disabled={listBusy} onClick={() => void loadUsers()}>
            {listBusy && <Spinner data-icon="inline-start" />}重试
          </Button></AlertAction>
        </Alert>
      </FramePanel>}
      {list.loaded && users.length === 0 && <FramePanel>
        <EmptyState title="暂无平台用户" desc="创建第一个平台登录账号，初始密码由服务端生成。"
          action={<Button type="button" size="sm" disabled={actionsLocked} onClick={openCreate}>
            <UserPlus data-icon="inline-start" />添加用户
          </Button>} />
      </FramePanel>}
      {users.length > 0 && !visible.length && <FramePanel>
        <EmptyState icon={<Search />} title="没有匹配的账号" desc="请检查工号、姓名或邮箱。"
          action={<Button variant="outline" size="sm" onClick={() => setQuery('')}>清除搜索</Button>} />
      </FramePanel>}
      {visible.length > 0 && <FramePanel className="p-0">
        <PlatformUsersTable users={visible} currentUsername={currentUsername} pending={pending}
          onReset={requestReset} onToggleEnabled={requestToggleEnabled} />
      </FramePanel>}
    </Frame>

    <AddPlatformUserDialog open={addOpen} busy={createBusy} error={createError} onOpenChange={changeAddOpen} onSubmit={create} />
    <ResetPlatformUserPasswordDialog account={resetTarget} busy={resetBusy} error={resetError} onOpenChange={changeResetOpen} onConfirm={reset} />
    <SetPlatformUserEnabledDialog account={enabledTarget} busy={enabledBusy} error={enabledError} onOpenChange={changeEnabledOpen} onConfirm={toggleEnabled} />
    {credential && <OneTimePasswordDialog key={`${credential.action}-${credential.user.id}`} credential={credential} onClose={() => setCredential(null)} />}
  </div>
}
