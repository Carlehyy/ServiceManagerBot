import { toast } from 'sonner'
import { downloadBlob } from '@/components/ai-content/actions'
import { ExportError } from '@/components/office/exportError'
import { api } from '@/lib/api'
import { DIGITAL_EMPLOYEE_PATH, type DigitalEmployeeAsk, type DigitalEmployeeMessage } from './digitalEmployeeApi'
import { transcriptEntries } from './digitalEmployeeFlow'

const exportFormats = { md: 'Markdown', pdf: 'PDF', docx: 'Word', xlsx: 'Excel', json: 'JSON' } as const
type Format = keyof typeof exportFormats
export const formats = Object.entries(exportFormats) as [Format, string][]
type Snapshot = {
  conversation: { title: string; agentName: string }
  messages: DigitalEmployeeMessage[]
  asks: DigitalEmployeeAsk[]
}

export async function exportConversation(id: string, format: Format = 'json') {
  const note = toast.loading('正在导出会话…')
  try {
    const snapshot = await api<Snapshot>('GET', DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(id) + '/export')
    const { conversation, messages, asks } = snapshot
    const title = conversation.title || '会话'
    let blob: Blob
    if (format === 'json') blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' })
    else {
      const blocks = transcriptEntries(conversation, { name: conversation.agentName }, messages,
        asks.filter(ask => ask.status === 'answered' || ask.status === 'submitted'))
      if (!blocks.length) blocks.push({ text: '# ' + title })
      if (format === 'docx' || format === 'xlsx')
        blob = await (await import('@/components/office/documents')).transcriptOffice(format, title, blocks)
      else if (format === 'pdf') blob = await (await import('./employeePdf')).transcriptPdf(title, blocks)
      else blob = new Blob([blocks.map(entry => entry.text).join('\n\n')], { type: 'text/markdown;charset=utf-8' })
    }
    downloadBlob(blob, title.slice(0, 48) + '-' + id + '.' + format)
  } catch (error) { toast.error(error instanceof ExportError ? error.message : '会话导出失败，请刷新后重试') }
  finally { toast.dismiss(note) }
}
