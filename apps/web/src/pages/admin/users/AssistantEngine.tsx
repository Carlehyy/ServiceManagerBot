import { Cpu } from 'lucide-react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'

const engines: Readonly<Record<string, { name: string; logo: string }>> = {
  codex: { name: 'Codex', logo: '/engine-logos/codex.png' },
  zcode: { name: 'ZCode', logo: '/engine-logos/zcode.png' },
  deepseek: { name: 'DeepSeek Harness', logo: '/engine-logos/deepseek-harness.svg' },
}

export function AssistantEngine({ preset, fallback }: { preset?: string; fallback: string }) {
  const engine = preset && Object.hasOwn(engines, preset) ? engines[preset] : undefined
  if (!engine) return <span className="text-muted-foreground">{fallback}</span>

  return <span className="inline-flex min-w-0 items-center gap-2">
    <Avatar size="sm" aria-hidden="true">
      <AvatarImage src={engine.logo} alt="" className="object-contain p-0.5" />
      <AvatarFallback><Cpu className="size-3.5" /></AvatarFallback>
    </Avatar>
    <span className="wrap-anywhere font-medium">{engine.name}</span>
  </span>
}
