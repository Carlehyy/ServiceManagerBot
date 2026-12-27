import { createContext, useContext } from 'react'
import { Avatar, AvatarBadge, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { isMemberAvatarRef, type MemberAvatarRef, isProfilePreset, type ProfileAvatar, type ProfilePreset } from '../../../smbot/src/admin/profile-avatar-contract'

export const presetNames = {
  cat: '橘猫', panda: '熊猫', rabbit: '白兔', bear: '小熊', fox: '狐狸', chick: '小鸡',
} satisfies Record<ProfilePreset, string>

// 和侧栏助理共用插画色板，五官在浅色与深色主题下保持一致。
const ink = 'var(--cat-ink)'
const cream = 'var(--cat-cream)'
const gold = 'var(--cat-gold)'
const blush = 'var(--cat-blush)'
const brown = 'var(--cat-shade)'
const mint = 'var(--cat-iris)'
const portraits = {
  cat: { background: mint, fur: gold, ears: <path d="M9 29 10 9Q11 5 25 20H39Q53 5 54 9L55 29" />,
    markings: <path stroke={brown} strokeWidth="4" strokeLinecap="round" d="M23 19l2 5m7-7v6m9-4-2 5"/> },
  panda: { background: gold, fur: cream, ears: <g fill={ink}><circle cx="15" cy="19" r="10"/><circle cx="49" cy="19" r="10"/></g>,
    markings: <path fill={ink} d="M13 39c-3-8 10-16 14-8s-11 18-14 8m38 0c3-8-10-16-14-8s11 18 14 8"/> },
  rabbit: { background: blush, fur: cream, ears: <>
    <path d="M19 26C-3 3 22-10 28 23M45 26C67 3 42-10 36 23"/>
    <path stroke={blush} strokeWidth="4" strokeLinecap="round" d="m17 10 6 12m24-12-6 12"/></>, markings: null },
  bear: { background: cream, fur: brown, ears: <>
    <circle cx="15" cy="19" r="10"/><circle cx="49" cy="19" r="10"/>
    <g fill={gold}><circle cx="15" cy="19" r="5"/><circle cx="49" cy="19" r="5"/></g></>,
    markings: <ellipse cx="32" cy="44" rx="11" ry="9" fill={cream}/> },
  fox: { background: mint, fur: brown, ears: <>
    <path d="M10 31 6 6 29 20M54 31 58 6 35 20"/>
    <path fill={ink} d="m6 6 12 7-10 5M58 6l-12 7 10 5"/></>,
    markings: <path fill={cream} d="M7 35Q21 31 32 42 43 31 57 35 55 52 32 56 9 52 7 35"/> },
  chick: { background: cream, fur: gold, ears: <path d="M29 21Q11 5 32 12 40 0 43 8L36 20"/>, markings: null },
}

function Portrait({ preset }: { preset: ProfilePreset }) {
  const { background, fur, ears, markings } = portraits[preset]
  return <svg viewBox="0 0 64 64" className="size-full! rounded-full" aria-hidden>
    <circle cx="32" cy="32" r="32" fill={background}/>
    <g fill={fur}>
      <ellipse cx="32" cy="66" rx="20" ry="17"/>
      {ears}
      <ellipse cx="32" cy={preset === 'rabbit' ? 38 : 35} rx="25" ry={preset === 'rabbit' ? 19 : 21}/>
    </g>
    {markings}
    {[21, 43].map(x => <g key={x}>
      <ellipse cx={x} cy="35" rx="3.3" ry="4.4" fill={ink}/>
      <circle cx={x - 1} cy="33.5" r="1.4" fill={cream}/>
      <ellipse cx={x === 21 ? 15 : 49} cy="42" rx="4" ry="2.4" fill={blush}/>
    </g>)}
    {preset === 'chick' ? <path fill={brown} d="M23 41Q32 31 41 41Q32 52 23 41"/> : <>
      <path fill={ink} d="M28 39Q32 37 36 39Q32 47 28 39"/>
      <path fill="none" stroke={ink} strokeWidth="2" strokeLinecap="round" d="M26 45q3 3 6-2 3 5 6 2"/>
    </>}
  </svg>
}

export const CurrentAvatar = createContext<ProfileAvatar>(null)

export function AccountAvatar({ name, value, avatarRef, title, online, size = 'default' }: {
  name: string
  value?: ProfileAvatar
  avatarRef?: MemberAvatarRef
  title?: string
  online?: boolean
  size?: 'sm' | 'default' | 'lg'
}) {
  const current = useContext(CurrentAvatar)
  const avatar = avatarRef === 'self' ? current : isMemberAvatarRef(avatarRef) ? avatarRef : value
  const src = avatar?.startsWith('photo:') ? '/api/member-avatars/' + avatar.slice(6)
    : avatar?.startsWith('data:image/png;base64,') ? avatar : undefined
  return <Avatar size={size} title={title} aria-hidden>
    {src && <AvatarImage key={src} src={src} alt="" />}
    <AvatarFallback>
      {isProfilePreset(avatar) ? <Portrait preset={avatar}/> : Array.from(name.trim())[0]?.toUpperCase() || '人'}
    </AvatarFallback>
    {online !== undefined && <AvatarBadge className={online ? "bg-success" : "bg-muted-foreground"} />}
  </Avatar>
}
