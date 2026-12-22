/**
 * 成员知识库里仅有的两处浏览器文件能力：调起系统文件选择框、把取回的原文存到本机。
 * 页面不渲染原生文件输入框（界面约定禁用原生控件），这里临时建一个不进布局的输入框，只为调起选择框。
 */
import { KNOWLEDGE_FILE_ACCEPT } from './memberFlow'

/** 文件夹模式保留浏览器提供的相对路径，取消时返回空列表。 */
export function pickKnowledgeFiles(directory: boolean): Promise<File[]> {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = KNOWLEDGE_FILE_ACCEPT
    input.multiple = true
    if (directory) {
      if (!('webkitdirectory' in input)) return reject(new Error('directory_picker_unavailable'))
      input.webkitdirectory = true
    }
    input.setAttribute('aria-hidden', 'true')
    input.style.display = 'none'
    let settled = false
    const finish = (files: File[]) => {
      if (settled) return
      settled = true
      input.remove()
      resolve(files)
    }
    input.addEventListener('change', () => finish(Array.from(input.files ?? [])), { once: true })
    input.addEventListener('cancel', () => finish([]), { once: true })
    document.body.appendChild(input)
    try {
      input.click()
    } catch (error) {
      input.remove()
      reject(error)
    }
  })
}

/** 文件名只保留最后一段：响应头或资料名里的路径分隔符不能决定文件落在哪个目录。 */
function downloadName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? ''
  return base.replace(/[\u0000-\u001f\u007f]/g, '').trim() || 'download'
}

/** 把取回的原文交给浏览器保存。对象地址在下载开始后释放，过早回收会让部分浏览器拿不到文件。 */
export function saveKnowledgeDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = downloadName(filename)
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  try {
    anchor.click()
  } finally {
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  }
}
