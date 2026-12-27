import {
  BookOpen,
  BookOpenText,
  ChartCandlestick,
  Clapperboard,
  CloudSun,
  Copy,
  FileSearch,
  Flame,
  GitGraph,
  Globe2,
  Link2,
  MessageCircle,
  Plug,
  Ruler,
  ScanQrCode,
  type LucideIcon,
} from 'lucide-react'
import type { MarketManifest } from '../../../../../smbot/src/integrations/plugins/octop'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Separator } from '@/components/ui/separator'
import { copyText } from '@/lib/clipboard'
import { IconTile } from '@/components/reui/icon-tile'
import type { PluginGroup } from '../../../../../smbot/src/integrations/plugins/groups'
import type { Plugins } from '../../../../../smbot/src/integrations/plugins/service'

type Manifest = ReturnType<Plugins['view']>['manifest']

export type Summary = Pick<Manifest, 'id' | 'name' | 'version' | 'description' | 'kind'> & {
  group?: PluginGroup
}

export const groupLabels = {
  lifestyle: '生活',
  news: '资讯',
  finance: '财经',
  media: '影音',
  fun: '趣味',
  games: '游戏',
  tools: '工具',
  ops: '运维',
  business: '业务集成',
  skill: '技能',
  messaging: '消息通知',
} satisfies Record<PluginGroup, string>

export function category(m: Summary) {
  return groupLabels[m.group ?? (m.kind === 'skill' ? 'skill' : m.kind === 'builtin' ? 'messaging' : 'business')]
}

type IconStyle = [LucideIcon, 'orange' | 'teal' | 'slate' | 'violet' | 'rose' | 'blue' | 'green' | 'red' | 'amber']
const icons = {
  'hot-topics': [Flame, 'orange'],
  'short-link': [Link2, 'teal'],
  qrcode: [ScanQrCode, 'slate'],
  'github-trending': [GitGraph, 'violet'],
  'arxiv-search': [FileSearch, 'rose'],
  weather: [CloudSun, 'blue'],
  'market-quotes': [ChartCandlestick, 'green'],
  'movie-search': [Clapperboard, 'red'],
  'unit-convert': [Ruler, 'amber'],
  'ip-lookup': [Globe2, 'teal'],
  'daily-english': [BookOpenText, 'violet'],
} satisfies Record<MarketManifest['id'], IconStyle>

function iconStyle(m: Summary): IconStyle {
  if (m.kind === 'octop' && Object.hasOwn(icons, m.id)) return icons[m.id as keyof typeof icons]
  if (m.kind === 'skill') return [BookOpen, 'violet']
  if (m.kind === 'builtin') return [MessageCircle, 'blue']
  return [Plug, 'slate']
}

export function PluginIcon({ m }: { m: Summary }) {
  const [Icon, color] = iconStyle(m)
  return (
    <IconTile variant="soft" data-swatch={color}>
      <Icon aria-hidden />
    </IconTile>
  )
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

export function PluginDetails({ manifest, writes, source }: { manifest: Manifest; writes: boolean; source?: string }) {
  return (
    <>
      <dl className="grid grid-cols-2 gap-4">
        {[
          ['分类', category(manifest)],
          [
            '来源',
            source === 'personal'
              ? '个人上传'
              : manifest.kind === 'octop'
                ? 'Octop 市场适配'
                : manifest.kind === 'builtin'
                  ? '平台内置'
                  : source === 'market'
                    ? '插件市场'
                    : '个人上传',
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
