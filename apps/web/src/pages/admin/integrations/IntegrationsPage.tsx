import { PluginList } from './PluginList'

export function IntegrationsPage({ username }: { username: string }) {
  return <PluginList key={username} username={username} />
}
