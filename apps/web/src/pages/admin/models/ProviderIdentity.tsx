import { CircleCheck, CircleDashed, CirclePause, KeyRound } from 'lucide-react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/reui/badge'
import { categories, type Draft, type PublicProvider } from './catalog'
import { configurationStatus, logoOf } from './providerStatus'

export function ProviderLogo({ provider, large }: { provider: Draft; large?: boolean }) {
  const Icon = categories[provider.kind].icon
  const src = logoOf(provider)
  return <Avatar size={large ? 'lg' : 'default'} aria-hidden="true" className="bg-identity-foreground">
    {src && <AvatarImage src={src} alt="" className="object-contain p-1.5" />}
    <AvatarFallback><Icon className="size-4" /></AvatarFallback>
  </Avatar>
}

export function ProviderStatus({ provider }: { provider?: PublicProvider }) {
  const label = configurationStatus(provider)
  if (label === '未配置') return <Badge variant="outline" className="text-muted-foreground"><CircleDashed />{label}</Badge>
  if (provider?.registrationOnly && label !== '已停用' && label !== '模型均已停用')
    return <Badge variant="outline">仅登记，云端对话不可用</Badge>
  if (label === '已配置') return <Badge variant="success-light"><CircleCheck /><span className="text-foreground">{label}</span></Badge>
  if (label === '已停用' || label === '模型均已停用') return <Badge variant="warning-light"><CirclePause />{label}</Badge>
  return <Badge variant="warning-light"><KeyRound />{label}</Badge>
}
