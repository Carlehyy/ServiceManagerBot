/** WeLinkBot WS / HTTP 协议形状。本模块不发起连接。 */

export interface AuthFrame {
  type: "auth"
  secret: string
}

export interface ActionFrame {
  type: "action"
  action: string
  params: Record<string, unknown>
  req_id?: string
}

export function authFrame(secret: string): AuthFrame {
  return { type: "auth", secret }
}

export function sendTextAction(account: string, text: string): ActionFrame {
  return { type: "action", action: "im_send_text_message_to_single", params: { account, text } }
}

export function quoteReplyAction(receiverId: string, msgId: string, text: string): ActionFrame {
  return {
    type: "action",
    action: "im_send_combine_forward_message_reply",
    params: { receiverId, msgId, replyContent: text },
  }
}

export function emojiReplyAction(receiverId: string, msgId: string, emojiId = "\u2060[收到]"): ActionFrame {
  return {
    type: "action",
    action: "im_add_emoji_reply",
    params: { receiverId, msgId, emojiId },
  }
}

export function downloadFileAction(umUrl: string, accessCode: string, filename: string, reqId: string): ActionFrame {
  return { type: "action", action: "im_download_file", req_id: reqId, params: { umUrl, umPlainAccessCode: accessCode, fileName: filename, _reqId: reqId } }
}
