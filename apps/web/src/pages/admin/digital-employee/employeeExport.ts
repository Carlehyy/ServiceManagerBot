import { toast } from 'sonner'
import { api } from '@/lib/api'
import { DIGITAL_EMPLOYEE_PATH } from './digitalEmployeeApi'

export async function exportConversation(id: string) {
  try {
    const snapshot = await api<{ conversation: { title: string } }>('GET',
      DIGITAL_EMPLOYEE_PATH + '/conversations/' + encodeURIComponent(id) + '/export')
    const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' }))
    const link = document.createElement('a')
    link.href = url
    link.download = (snapshot.conversation.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 48) || '会话') + '-' + id + '.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 30000)
  } catch { toast.error('会话导出失败，请刷新后重试') }
}
