
/** 回复方式：群聊必须引用原消息，私聊直接回复、不引用。 */

export const REPLY_QUOTE = "quote"
export const REPLY_DIRECT = "direct"
export type ReplyMode = typeof REPLY_QUOTE | typeof REPLY_DIRECT

export function replyMode(isPrivate: boolean): ReplyMode {
  return isPrivate ? REPLY_DIRECT : REPLY_QUOTE
}
