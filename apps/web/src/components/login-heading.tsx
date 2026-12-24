import { useContext } from 'react'
import { TeamName } from '@/lib/team-name'
import { Skeleton } from '@/components/ui/skeleton'

/** 登录页与管理员的名称预览共用同一套换行规则。 */
export function LoginHeading({ preview }: { preview?: string }) {
  const name = useContext(TeamName)
  const Title = preview ? 'p' : 'h1'
  const title = preview ?? name
  return title
    ? <Title className="min-w-0 text-center text-2xl font-semibold text-balance [overflow-wrap:anywhere] sm:text-3xl">{title}</Title>
    : <Skeleton className="mx-auto h-8 w-40 sm:h-9" />
}
