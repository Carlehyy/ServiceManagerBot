import { PageHead } from '@/components/layout'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { SystemConfigSection } from './ConfigSection'
import { L2Section } from './L2Section'
import { RuntimeSection } from './RuntimePage'

/** 系统配置归位页（07）：①身份与对话行为 ②功能参数 ③Agent 与路径（L0 需重启）④密钥（只显状态）⑤L2 文案 ⑥运行与日志，同一 Tab 内分小节。
 *  名单与角色相关键在「用户配置」维护（跳过清单见 ./sections.ts 的 USERS_OWNED_CONFIG_KEYS）；分类标注详见 ./NOTES.md。 */
export function SystemPage() {
  return <>
    <PageHead title="系统配置" desc="系统级配置归位页：身份与对话行为、功能参数、Agent 与路径、密钥状态、L2 文案，以及运维区（进程、端口、日志、PM2 控制）。名单与角色相关键在「用户配置」维护。" />
    <Alert className="mb-6"><AlertDescription>
      字段分类标注：本页各项均为「现有已有（保持可编辑）」或「仅归位」（自原配置/运行页搬来、语义不变）；未确认的新能力一律不做，清单见 pages/admin/system/NOTES.md。
    </AlertDescription></Alert>
    <div className="space-y-10">
      <SystemConfigSection />
      <L2Section />
      <RuntimeSection />
    </div>
  </>
}
