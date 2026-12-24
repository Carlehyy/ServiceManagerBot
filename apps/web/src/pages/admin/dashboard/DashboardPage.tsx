import { Connections } from '../../../../signal/features/connections/components/connections'
import { LinkedCampaigns } from '../../../../signal/features/home/components/linked-campaigns'
import '../../../../signal/styles.css'

export default function DashboardPage() {
  return (
    <div className="signal-home min-w-0">
      <h1 className="sr-only">运营看板</h1>
      <Connections heading={false} actions={false} fullWidth className="min-h-0">
        {(connections) => <LinkedCampaigns connections={connections} />}
      </Connections>
    </div>
  )
}
