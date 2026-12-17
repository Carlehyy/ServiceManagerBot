/**
 * 把文本复制到剪贴板，返回是否成功。同事用局域网 IP 打开后台时页面不是安全上下文，navigator.clipboard 不存在，
 * 这时退回隐藏文本框 + execCommand。文本框放进当前打开的对话框里，免得被对话框的焦点管理把焦点抢回去。
 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 被拒绝或不可用：继续走下面的回退。
    }
  }
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const holder = active?.closest('[role="dialog"]') ?? document.body
  const scratch = document.createElement('textarea')
  scratch.value = text
  scratch.setAttribute('readonly', '')
  scratch.setAttribute('aria-hidden', 'true')
  scratch.style.position = 'fixed'
  scratch.style.opacity = '0'
  holder.appendChild(scratch)
  let copied = false
  try {
    scratch.select()
    copied = document.execCommand('copy')
  } catch {
    copied = false
  }
  scratch.remove()
  active?.focus()
  return copied
}
