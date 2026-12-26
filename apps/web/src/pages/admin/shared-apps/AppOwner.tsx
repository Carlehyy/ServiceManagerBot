import { AccountAvatar } from '@/components/account-avatar'
import type { SharedApp } from './sharedAppsApi'
import { sharedAppOwnerLabel } from './sharedAppsFlow'

export function AppOwner({ app }: { app: SharedApp }) {
  return <span className="inline-flex min-w-0 items-center gap-1.5">
    {app.owner.avatarRef && <AccountAvatar size="sm" name={app.owner.displayName} avatarRef={app.owner.avatarRef} />}
    <span className="truncate">{sharedAppOwnerLabel(app)}</span>
  </span>
}
