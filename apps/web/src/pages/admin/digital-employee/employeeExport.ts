import { toast } from 'sonner'
import { api } from '@/lib/api'
import { DIGITAL_EMPLOYEE_PATH, type DigitalEmployeeAsk, type DigitalEmployeeMessage } from './digitalEmployeeApi'
import { transcriptEntries } from './digitalEmployeeFlow'

const exportFormats = { md: 'Markdown', pdf: 'PDF', json: 'JSON' } as const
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
        asks.filter(ask => ask.status === 'answered'))
      if (!blocks.length) blocks.push({ text: '# ' + title })
      blob = format === 'pdf' ? await (await import('./employeePdf')).transcriptPdf(title, blocks)
        : new Blob([blocks.map(entry => entry.text).join('\n\n')], { type: 'text/markdown;charset=utf-8' })
    }
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 48) + '-' + id + '.' + format
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  } catch { toast.error('会话导出失败，请刷新后重试') }
  finally { toast.dismiss(note) }
}
