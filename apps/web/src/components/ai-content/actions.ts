import { toast } from 'sonner'
import { copyText } from '@/lib/clipboard'

export function copyContent(text: string, name: string) {
  void copyText(text).then(ok => toast(ok ? '已复制' + name : '复制失败，请手动选择文字'))
}

export function downloadContent(content: string, name: string, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([content], { type: type + ';charset=utf-8' }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}
