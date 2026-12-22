import { useState, type ComponentProps } from 'react'
import { Tabs } from '@/components/ui/tabs'

/** 首屏只播放页面入场，用户切换标签时才让新面板淡入。 */
export function WorkspaceTabs({ onValueChange, ...props }: ComponentProps<typeof Tabs>) {
  const [switched, setSwitched] = useState(false)
  return <Tabs {...props} data-switched={switched || undefined} onValueChange={value => {
    setSwitched(true)
    onValueChange?.(value)
  }} />
}
