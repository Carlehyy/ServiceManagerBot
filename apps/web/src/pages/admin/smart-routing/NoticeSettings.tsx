import { useEffect, useState } from 'react'
import { BellRing } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import {
  NOTICE_PREFERENCE_EVENT, SMART_ROUTING_CHANGED_EVENT, SMART_ROUTING_PATH, smartRoutingErrorMessage, type NoticePreference,
} from './smartRoutingApi'

type Settings = { memberId: number; preference: NoticePreference }

export function NoticeSettings({ memberId, preference }: Settings) {
  const [saved, setSaved] = useState(preference)
  const [saving, setSaving] = useState(false)
  const current = saved.revision >= preference.revision ? saved : preference

  useEffect(() => {
    function receive(event: Event) {
      const data = (event as CustomEvent<Settings>).detail
      if (data.memberId === memberId) setSaved(old => data.preference.revision > old.revision ? data.preference : old)
    }
    window.addEventListener(NOTICE_PREFERENCE_EVENT, receive)
    return () => window.removeEventListener(NOTICE_PREFERENCE_EVENT, receive)
  }, [memberId])

  async function save(autoOpen: boolean) {
    setSaving(true)
    try {
      const next = await api<NoticePreference>('PUT', SMART_ROUTING_PATH + '/notices', {
        memberId, autoOpen, revision: current.revision,
      })
      setSaved(old => next.revision > old.revision ? next : old)
      toast.success(autoOpen ? '新决策将自动弹出' : '已切换为卡片提醒')
    } catch (error) {
      toast.error(smartRoutingErrorMessage(error, '未能保存提醒设置，请重试'))
    } finally {
      setSaving(false)
      window.dispatchEvent(new Event(SMART_ROUTING_CHANGED_EVENT))
    }
  }

  return <Popover>
    <PopoverTrigger asChild>
      <Button type="button" size="sm" variant="outline"><BellRing data-icon="inline-start" aria-hidden />提醒设置</Button>
    </PopoverTrigger>
    <PopoverContent align="end" collisionPadding={12} aria-label="提醒设置">
      <PopoverHeader>
        <PopoverTitle className="flex items-center justify-between gap-3">
          <Label htmlFor="auto-open-decision">自动弹出待决策事项</Label>
          <Switch id="auto-open-decision" checked={current.autoOpen} disabled={saving}
            aria-describedby="auto-open-description" onCheckedChange={save} />
        </PopoverTitle>
      </PopoverHeader>
      <PopoverDescription id="auto-open-description">
        {current.autoOpen
          ? '同一批决策只在一个前台窗口弹出。正在输入、查看列表、已打开弹窗或最小化时，当前窗口只更新提醒。'
          : '默认显示卡片。开启后，新决策会在当前页面自动弹出。'}
      </PopoverDescription>
    </PopoverContent>
  </Popover>
}
