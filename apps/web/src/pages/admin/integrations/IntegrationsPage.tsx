import { PageHead } from '@/components/layout'
import { PluginList } from './PluginList'

export function IntegrationsPage({ username }: { username: string }) {
  return (
    <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-4">
      <PageHead title="我的插件" />
      <PluginList username={username} />
    </div>
  )
}
