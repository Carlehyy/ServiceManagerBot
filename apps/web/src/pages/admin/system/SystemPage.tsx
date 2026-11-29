import { PageHead } from '@/components/layout'
import { SystemConfigSection } from './ConfigSection'
import { BotRuntimePage } from './RuntimePage'

/** 系统配置壳页（00）：并列展示剩余 L1 字段 + L2 文案 + 运行/日志/PM2（运维区，非运行总览）。 */
export function SystemPage() {
  return <>
    <PageHead title="系统配置" desc="系统级 L1 策略字段、L2 文案（prompts / templates），以及运维区（进程、端口、日志、PM2 控制）。名单与角色相关键在「用户配置」维护。" />
    <div className="space-y-8">
      <SystemConfigSection />
      <BotRuntimePage />
    </div>
  </>
}
