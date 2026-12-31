import { createContext, useRef, useState, type ReactNode, type RefObject } from 'react'
import type { Space } from './personal-assistant'

// 设置页和悬浮窗独立挂载。临时只读仅在当前账号的这次窗口中生效，不写入个人空间。
type AssistantSession = {
  chatRevision: number
  setChatRevision: (revision: number) => void
  readOnly: boolean
  setReadOnly: (value: boolean) => void
  launcher: RefObject<{
    minimize: () => void
    open: (room?: string) => void
    refresh: (name: string) => void
  } | null>
  chat: RefObject<{
    room?: string
    apply: (next: Space) => void
    select: (id: string) => void
  } | null>
}

export const AssistantSession = createContext<AssistantSession | null>(null)

export function AssistantSessionProvider({ children }: { children: ReactNode }) {
  const [chatRevision, setChatRevision] = useState(0)
  const [readOnly, setReadOnly] = useState(false)
  const launcher = useRef<AssistantSession['launcher']['current']>(null)
  const chat = useRef<AssistantSession['chat']['current']>(null)
  return <AssistantSession.Provider value={{ chatRevision, setChatRevision, readOnly, setReadOnly, launcher, chat }}>
    {children}
  </AssistantSession.Provider>
}
