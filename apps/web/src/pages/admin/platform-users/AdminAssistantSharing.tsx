import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { ApiError } from '@/lib/api'
import { botApi } from '@/lib/botApi'
import { EmptyState } from '@/components/layout'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { AcpShareControl, AcpWorkspaceProvider } from '../users/AcpWorkspacePanels'
import type { AcpWorkspaceView } from '../users/acpWorkspace'

function validWorkspace(value: unknown): value is AcpWorkspaceView {
  const workspace = value as AcpWorkspaceView | null
  return Boolean(workspace && typeof workspace.revision === 'string' && workspace.revision
    && Array.isArray(workspace.profiles) && workspace.profiles.every(profile => typeof profile.id === 'string'
      && typeof profile.name === 'string' && typeof profile.canShare === 'boolean')
    && Array.isArray(workspace.hosts) && Array.isArray(workspace.agents) && Array.isArray(workspace.presets)
    && Array.isArray(workspace.offlineAgentIds) && typeof workspace.sharingEnabled === 'boolean'
    && (workspace.secretsStatus === 'ready' || workspace.secretsStatus === 'unavailable')
    && typeof workspace.daemon === 'object' && workspace.daemon !== null
    && typeof workspace.nodes === 'object' && workspace.nodes !== null)
}

/** 管理员工作区只呈现服务器明确判定为本人所有的助手，不渲染成员名下资源。 */
export function adminShareableProfiles(workspace: AcpWorkspaceView) {
  return workspace.profiles.filter(profile => profile.canShare)
}

export function AdminAssistantSharingPanel({ workspace }: { workspace: AcpWorkspaceView }) {
  const profiles = adminShareableProfiles(workspace)
  return <Frame spacing="sm">
    <FrameHeader>
      <div className="flex min-w-0 flex-col gap-0.5">
        <FrameTitle role="heading" aria-level={2}>团队助手共享</FrameTitle>
        <FrameDescription>开启后，全体成员可在数字员工里使用你名下的助手；对话会在你的电脑上运行。</FrameDescription>
      </div>
    </FrameHeader>
    <FramePanel>
      <p className="text-xs text-muted-foreground">助手使用你的 Agent 登录和工作目录。需要授权的操作仍会自动拒绝；这不是系统级沙箱。</p>
      {profiles.length === 0
        ? <EmptyState title="暂无可共享助手" desc="管理员账号名下登记的助手会显示在这里。" />
        : <ul className="flex flex-col gap-3" aria-label="本人可共享的助手">
          {profiles.map(profile => <li key={profile.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-border pt-3 first:border-t-0 first:pt-0">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="truncate font-medium">{profile.name}</span>
              <span className="font-mono text-xs text-muted-foreground">{profile.id}</span>
            </div>
            <AcpShareControl agentId={profile.id} />
          </li>)}
        </ul>}
    </FramePanel>
  </Frame>
}

export function AdminAssistantSharing() {
  const [workspace, setWorkspace] = useState<AcpWorkspaceView>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const sequence = useRef(0)
  const reload = useCallback(async () => {
    const request = ++sequence.current
    setBusy(true)
    try {
      const result: unknown = await botApi('GET', '/acp/workspace')
      if (request !== sequence.current) return
      if (!validWorkspace(result)) throw new Error('助手共享数据不完整，请检查服务版本。')
      setWorkspace(result)
      setError('')
    } catch (caught) {
      if (request !== sequence.current) return
      setError(caught instanceof ApiError ? caught.message : caught instanceof Error ? caught.message : '助手共享列表加载失败')
    } finally {
      if (request === sequence.current) setBusy(false)
    }
  }, [])
  useEffect(() => {
    void reload()
    return () => { sequence.current++ }
  }, [reload])

  if (error && !workspace) return <Frame spacing="sm">
    <FrameHeader><div className="flex min-w-0 flex-col gap-0.5"><FrameTitle role="heading" aria-level={2}>团队助手共享</FrameTitle><FrameDescription>只管理当前管理员账号名下的助手共享。</FrameDescription></div></FrameHeader>
    <FramePanel><Alert variant="destructive"><AlertTitle>助手共享列表加载失败</AlertTitle><AlertDescription>{error}</AlertDescription>
      <AlertAction><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void reload()}>
        {busy && <RefreshCw data-icon="inline-start" />}重试
      </Button></AlertAction></Alert></FramePanel>
  </Frame>
  if (!workspace) return <Frame spacing="sm" aria-busy="true">
    <FrameHeader><Skeleton className="h-5 w-40" /></FrameHeader>
    <FramePanel><div className="flex flex-col gap-3" role="status" aria-label="正在加载团队助手共享"><Skeleton className="h-10 w-full" /><Skeleton className="h-10 w-full" /></div></FramePanel>
  </Frame>
  return <div className="flex flex-col gap-2">
    {error && <Alert variant="destructive"><AlertTitle>共享状态尚未同步</AlertTitle><AlertDescription>{error}</AlertDescription>
      <AlertAction><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void reload()}>
        {busy && <RefreshCw data-icon="inline-start" />}重试
      </Button></AlertAction></Alert>}
    <AcpWorkspaceProvider workspace={workspace} disabled={Boolean(error)} onChange={reload}>
      <AdminAssistantSharingPanel workspace={workspace} />
    </AcpWorkspaceProvider>
  </div>
}
