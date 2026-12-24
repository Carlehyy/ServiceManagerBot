import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { copyText } from '@/lib/clipboard'
import type { MarketManifest } from '../../../../../smbot/src/integrations/plugins/octop'
import type { Plugins } from '../../../../../smbot/src/integrations/plugins/service'

type Manifest = ReturnType<Plugins['view']>['manifest']

export type Summary = Pick<Manifest, 'id' | 'name' | 'version' | 'description' | 'kind'> & {
  group?: MarketManifest['group']
}

export function category(m: Summary) {
  if (m.kind === 'octop') return m.group === 'news' ? '资讯' : '实用工具'
  if (m.kind === 'skill') return '技能'
  if (m.kind === 'builtin') return '消息通知'
  return '业务集成'
}

async function copyExample(value: string) {
  try {
    if (await copyText(value)) {
      toast.success('已复制示例')
      return
    }
  } catch {}
  toast.error('复制失败，请手动选择示例文字')
}

export function PluginDetails({ manifest, writes }: { manifest: Manifest; writes: boolean }) {
  return (
    <>
      <dl className="grid grid-cols-2 gap-4">
        {[
          ['分类', category(manifest)],
          [
            '来源',
            manifest.kind === 'octop' ? 'Octop 市场适配' : manifest.kind === 'builtin' ? '平台内置' : '个人上传',
          ],
          ['版本', manifest.version],
          ['使用范围', '仅本人'],
        ].map(([label, value]) => (
          <div key={label} className="flex flex-col gap-1">
            <dt className="text-muted-foreground text-xs">{label}</dt>
            <dd className="font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      {manifest.kind === 'octop' && (
        <div className="flex flex-col gap-2">
          <Separator />
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-medium">超级助理使用示例</h3>
            <Button size="sm" variant="ghost" onClick={() => void copyExample(manifest.example)}>
              <Copy data-icon="inline-start" />
              复制
            </Button>
          </div>
          <p className="select-text">{manifest.example}</p>
          <p className="text-sm text-muted-foreground">
            {writes ? '创建短链接前需要你确认完整网址。' : '无需配置密钥，启用后即可使用。'}
          </p>
        </div>
      )}
    </>
  )
}
