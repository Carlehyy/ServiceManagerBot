import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { sources, type Kind } from './channelApi'

export function ChannelLogo({ kind }: { kind: Kind }) {
  const { logo, icon: Fallback } = sources[kind]
  return <Avatar aria-hidden="true" className="bg-identity-foreground">
    <AvatarImage src={logo} alt="" className="object-contain p-1" />
    <AvatarFallback><Fallback className="size-4" /></AvatarFallback>
  </Avatar>
}
