import { useState } from 'react'
import { Save } from 'lucide-react'
import { PageHead } from '@/components/layout'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { SystemConfigSection, useSystemConfig } from './ConfigSection'
import { L2Section } from './L2Section'
import { RuntimeSection } from './RuntimePage'
import { RuntimeSidebar } from './RuntimeSidebar'

type SystemTab = 'config' | 'l2' | 'runtime'

/** 标签栏右侧的生效说明（对齐设计稿）。 */
const RELOAD_HINT = 'L1 配置保存后约 5 秒生效 · L0 配置需重启服务'

/** 标签栏与编辑器标签统一加高的触发区（命中区域更大，下划线位置对齐设计稿）。 */
const TAB_TRIGGER_CLASS = 'h-10'

/** 系统配置归位页：参数、L2 文案与运行日志分区展示，职责与既有接口保持不变。 */
export function SystemPage() {
  const [tab, setTab] = useState<SystemTab>('config')
  const [logSource, setLogSource] = useState<string | undefined>(undefined)
  // 参数草稿提升到页面级：页头「保存改动」与参数区共用同一份草稿，保存规则不变。
  const config = useSystemConfig()

  /** 侧栏「查看完整日志」：切到「运行与日志」并定位到同一日志源。 */
  const openLogs = (source: string) => { setLogSource(source); setTab('runtime') }

  return <>
    <PageHead
      title="系统配置"
      desc="管理系统参数、L2 文案、运行状态与日志"
      right={tab === 'config' ? <Button onClick={config.save} disabled={!config.dirty.length}>
        <Save data-icon="inline-start" />保存改动{config.dirty.length ? `（${config.dirty.length}）` : ''}
      </Button> : undefined}
    />
    <Tabs value={tab} onValueChange={v => setTab(v as SystemTab)} className="gap-4">
      <div className="rounded-2xl bg-card px-4 pb-1 pt-2 shadow-lift sm:px-6">
        <div className="flex flex-wrap items-stretch justify-between gap-x-6">
          <TabsList variant="line">
            <TabsTrigger value="config" className={TAB_TRIGGER_CLASS}>系统参数</TabsTrigger>
            <TabsTrigger value="l2" className={TAB_TRIGGER_CLASS}>L2 文案</TabsTrigger>
            <TabsTrigger value="runtime" className={TAB_TRIGGER_CLASS}>运行与日志</TabsTrigger>
          </TabsList>
          <p className="self-center py-3 text-xs leading-5 text-muted-foreground">{RELOAD_HINT}</p>
        </div>
      </div>
      <TabsContent value="config" className="grid items-start gap-4 sm:gap-5 xl:grid-cols-[minmax(0,1fr)_360px] xl:gap-6">
        <div className="min-w-0"><SystemConfigSection config={config} /></div>
        <RuntimeSidebar onOpenLogs={openLogs} />
      </TabsContent>
      <TabsContent value="l2"><L2Section /></TabsContent>
      <TabsContent value="runtime"><RuntimeSection initialSource={logSource} /></TabsContent>
    </Tabs>
  </>
}
