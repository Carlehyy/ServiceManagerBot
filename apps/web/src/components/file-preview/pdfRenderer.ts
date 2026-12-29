import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { workspaceRead } from './workspaceRead'

export const usesPdf = (name: string) => /\.(pdf|docx?|xlsx?|pptx?|odt|ods|odp)$/i.test(name)

let pending: Promise<typeof import('pdfjs-dist')> | undefined

// 只预热带内容哈希的渲染资源。由浏览器缓存 worker，文档仍在用户点击后单独读取。
export function loadRenderer() {
  if (!pending) {
    pending = Promise.all([
      import('pdfjs-dist'),
      workspaceRead(workerUrl).then(response => response.arrayBuffer()),
    ]).then(([pdf]) => {
      pdf.GlobalWorkerOptions.workerSrc = workerUrl
      return pdf
    }).catch(error => {
      pending = undefined
      throw error
    })
  }
  return pending
}
