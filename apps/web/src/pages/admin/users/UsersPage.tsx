import { useEffect } from 'react'
import { Cable, UsersRound } from 'lucide-react'
import { WorkspaceTabs } from '@/components/workspace-tabs'
import { TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { useHashTabs } from '@/hooks/use-hash-tabs'
import { ChannelsPanel } from '../channels/ChannelsPanel'
import { usePolicyDraft } from './policyDraftContext'
import { PolicyDraftFrame, PolicySaveActions } from './policyDraftFrame'
import { PolicyPeopleTable } from './PeopleTable'

const tabs = ['channels', 'users-people'] as const

export function UsersPage() {
  const [tab, select] = useHashTabs(tabs, 'channels')
  return <WorkspaceTabs value={tab} onValueChange={value => select(value as typeof tab)} className="min-w-0 gap-4">
    <h1 className="sr-only">消息网关</h1>
    <TabsList>
      <TabsTrigger value="channels"><Cable aria-hidden />消息通道</TabsTrigger>
      <TabsTrigger value="users-people"><UsersRound aria-hidden />WeLink 名单</TabsTrigger>
    </TabsList>
    <TabsContent value="channels"><ChannelsPanel /></TabsContent>
    <TabsContent value="users-people"><WeLinkPeople /></TabsContent>
  </WorkspaceTabs>
}

export function WeLinkPeople() {
  return <PolicyDraftFrame showOverview={false} statusBar={false}><PeopleSections /></PolicyDraftFrame>
}

function PeopleSections() {
  const { draft, view, update } = usePolicyDraft()
  useEffect(() => {
    // 权限快照和页面模块异步加载，书签目标可能在浏览器初次尝试滚动后才挂载。
    const id = window.location.hash.slice(1)
    document.getElementById(id)?.scrollIntoView({ block: 'start' })
  }, [])
  // 框架保证快照就绪后才挂载名单；兜底空值。
  if (!draft || !view) return null
  return <div className="flex flex-col gap-4">
    <PolicyPeopleTable draft={draft} saved={view.policy} operators={view.operators} update={update} actions={<PolicySaveActions />} />
  </div>
}
