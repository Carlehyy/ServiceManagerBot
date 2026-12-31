import { createContext } from 'react'

export const DecisionSlot = createContext<(element: HTMLDivElement | null) => void>(() => {})

export type NoticeSlots = {
  inTeamChat: boolean
  slot: HTMLElement | null
  workspaceSlot: HTMLElement | null
  footerSlot: HTMLElement | null
}

// The assistant can open over team chat, but the chat itself hosts no work reminders.
export function noticeTarget({ inTeamChat, slot, workspaceSlot, footerSlot }: NoticeSlots) {
  return slot ?? (inTeamChat ? null : workspaceSlot ?? footerSlot)
}
