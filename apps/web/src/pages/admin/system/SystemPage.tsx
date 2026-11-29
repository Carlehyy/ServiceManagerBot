import { Activity, FileText, SlidersHorizontal } from 'lucide-react'
import { PageHead } from '@/components/layout'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { SystemConfigSection } from './ConfigSection'
import { L2Section } from './L2Section'
import { RuntimeSection } from './RuntimePage'

/** 系统配置归位页：参数、L2 文案与运行日志分区展示，职责与既有接口保持不变。 */
export function SystemPage() {
  return <>
    <PageHead title="系统配置" />
    <Tabs defaultValue="config">
      <TabsList className="w-full sm:w-fit">
        <TabsTrigger value="config"><SlidersHorizontal />系统参数</TabsTrigger>
        <TabsTrigger value="l2"><FileText />L2 文案</TabsTrigger>
        <TabsTrigger value="runtime"><Activity />运行与日志</TabsTrigger>
      </TabsList>
      <TabsContent value="config" className="mt-5"><SystemConfigSection /></TabsContent>
      <TabsContent value="l2" className="mt-5"><L2Section /></TabsContent>
      <TabsContent value="runtime" className="mt-5"><RuntimeSection /></TabsContent>
    </Tabs>
  </>
}
