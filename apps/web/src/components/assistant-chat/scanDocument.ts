import { loadRenderer } from '../file-preview/pdfRenderer'
import { workspaceRead } from '../file-preview/workspaceRead'
import type { Scan } from './documentSelection'

// Classify the preview locally. Only page numbers and selected text leave the browser.
// The server renders from the authenticated original on send.
export async function scanDocument(url: string, signal: AbortSignal, images: boolean,
  update: (page: number, scan: Scan) => void, retry?: { at: number; previous: Scan }) {
  const [lib, response] = await Promise.all([loadRenderer(), workspaceRead(url, signal)])
  const data = await response.arrayBuffer()
  signal.throwIfAborted()
  const task = lib.getDocument({ data, useSystemFonts: true })
  let encrypted = false
  const destroy = () => { void task.destroy().catch(() => {}) }
  task.onPassword = () => { encrypted = true; destroy() }
  signal.addEventListener('abort', destroy, { once: true })
  const ops = lib.OPS
  const graphical = new Set([ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageMaskXObject,
    ops.paintImageXObjectRepeat, ops.paintInlineImageXObjectGroup, ops.paintImageMaskXObjectGroup,
    ops.paintImageMaskXObjectRepeat, ops.shadingFill, ops.constructPath, ops.beginAnnotation])
  try {
    const doc = await task.promise
    if (doc.numPages > 120) throw new RangeError('文档超过 120 页，请拆分后读取。')
    const single = retry && retry.previous.texts.length === doc.numPages ? retry : undefined
    const scan: Scan = single ? {
      texts: single.previous.texts.slice(), pictures: single.previous.pictures.filter(p => p !== single.at),
      failed: single.previous.failed.filter(p => p !== single.at),
    } : { texts: Array<string>(doc.numPages).fill(''), pictures: [], failed: [] }
    for (let page = 1; page <= doc.numPages; page++) {
      if (single && single.at !== page) continue
      signal.throwIfAborted()
      update(page, { texts: scan.texts.slice(), pictures: scan.pictures.slice(), failed: scan.failed.slice() })
      try {
        const pdfPage = await doc.getPage(page)
        try {
          const content = await pdfPage.getTextContent()
          const text = content.items.map(t => 'str' in t ? t.str + (t.hasEOL ? '\n' : ' ') : '').join('').trim()
          scan.texts[page-1] = text.length <= 65536 ? text : ''
          if (images && (!scan.texts[page-1] || (await pdfPage.getOperatorList()).fnArray.some(op => graphical.has(op))))
            scan.pictures.push(page)
        } finally { pdfPage.cleanup() }
      } catch {
        signal.throwIfAborted()
        scan.failed.push(page)
        scan.texts[page-1] = ''
      }
    }
    signal.throwIfAborted()
    return scan
  } catch (error) {
    signal.throwIfAborted()
    if (encrypted) throw new Error('文档已加密，请先解密后重新上传。')
    if (error instanceof RangeError && error.message.includes('120 页')) throw error
    throw new Error('未能读取文档，请重试或下载原件。')
  } finally {
    signal.removeEventListener('abort', destroy)
    destroy()
  }
}
