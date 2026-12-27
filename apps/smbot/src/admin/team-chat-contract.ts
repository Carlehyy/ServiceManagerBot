import type { MemberAvatarRef } from "./profile-avatar-contract.js"

export const chatRoot = "/api/team-chat"
export const messageLimit = 4000

export interface Contact {
  username: string
  name: string
  avatarRef?: MemberAvatarRef
  online: boolean
}

export interface RecentChat extends Contact {
  latest: number
  preview: string
  time: number
  unread: number
}

export interface Inbox {
  unread: number
  recent?: RecentChat[]
  contact?: Contact
}

export interface ChatMessage {
  files?: ChatAttachment[]
  id: number
  mine: boolean
  text: string
  time: number
}

export interface MessagePage {
  messages: ChatMessage[]
  more: boolean
}

export const chatFileCount = 9
export const chatFileBytes = 8 * 1024 * 1024
export interface ChatAttachment {
  id: string
  name: string
  bytes: number
  image: boolean
}
