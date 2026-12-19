import { useEffect, useState } from 'react'
import { ChevronDown, KeyRound } from 'lucide-react'
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Frame, FrameDescription, FrameHeader, FramePanel, FrameTitle } from '@/components/reui/frame'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DialogContent } from '@/components/dialog-content'
import { Skeleton } from '@/components/ui/skeleton'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  daemonErrorText, hostAgentConfig,
  type AcpAgentConfig, type AcpAgentMcpServer, type AcpAgentSkill,
} from './acpWorkspace'

type ConfigState = { loading: boolean; config?: AcpAgentConfig; error?: string }

function McpTable({ items }: { items: AcpAgentMcpServer[] }) {
  return <Table>
    <TableHeader><TableRow>
      <TableHead>名称</TableHead><TableHead>类型</TableHead><TableHead>目标</TableHead><TableHead>凭据</TableHead>
    </TableRow></TableHeader>
    <TableBody>
      {items.map(item => <TableRow key={item.name}>
        <TableCell className="font-medium wrap-anywhere">{item.name}</TableCell>
        <TableCell>{item.transport ?? '—'}</TableCell>
        <TableCell className="wrap-anywhere">{item.target ?? '—'}</TableCell>
        <TableCell>{item.hasSecrets
          ? <Badge variant="outline"><KeyRound aria-hidden />含凭据字段</Badge>
          : <span className="text-muted-foreground">无</span>}</TableCell>
      </TableRow>)}
    </TableBody>
  </Table>
}

function SkillTable({ items }: { items: AcpAgentSkill[] }) {
  return <Table>
    <TableHeader><TableRow>
      <TableHead>名称</TableHead><TableHead>说明</TableHead><TableHead>调用方式</TableHead>
    </TableRow></TableHeader>
    <TableBody>
      {items.map(item => <TableRow key={item.name}>
        <TableCell className="font-medium wrap-anywhere">{item.name}</TableCell>
        <TableCell className="wrap-anywhere">{item.description ?? '—'}</TableCell>
        <TableCell>
          <span className="flex flex-wrap items-center gap-1">
            <Badge variant={item.modelInvocable ? 'outline' : 'warning-light'}>{item.modelInvocable ? '模型可自动调用' : '仅手动调用'}</Badge>
            {!item.userInvocable && <Badge variant="outline">不在斜杠命令中</Badge>}
          </span>
        </TableCell>
      </TableRow>)}
    </TableBody>
  </Table>
}

/** MCP 区块：只把启用中的排在前面，未启用的折叠起来——「当前在用的」才是使用者最关心的。 */
export function McpSection({ config }: { config: AcpAgentConfig }) {
  const enabled = config.mcp.filter(item => item.enabled)
  const disabled = config.mcp.filter(item => !item.enabled)
  return <Frame spacing="sm">
    <FrameHeader className="gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <FrameTitle role="heading" aria-level={3}>MCP</FrameTitle>
        {config.mcpSupported && <Badge variant="outline" className="tabular-nums">启用中 {enabled.length}</Badge>}
      </div>
      <FrameDescription>{config.mcpSupported
        ? `配置来源：${config.mcpSource ?? '本机配置文件'}`
        : '这个运行时不读取本机 MCP 配置。'}</FrameDescription>
    </FrameHeader>
    <FramePanel className="flex min-w-0 flex-col gap-3">
      {!config.mcpSupported
        ? <Alert variant="info">
          <AlertTitle>这个运行时不加载本机 MCP</AlertTitle>
          <AlertDescription>它只使用平台注入的 MCP，目标电脑上没有可读取的本机 MCP 配置；这里显示的不是「未配置」。</AlertDescription>
        </Alert>
        : !config.mcpFound
          ? <p className="text-xs leading-5 text-muted-foreground">未找到 MCP 配置文件。</p>
          : enabled.length === 0
            ? <p className="text-xs leading-5 text-muted-foreground">配置文件里没有启用中的 MCP server。</p>
            : <McpTable items={enabled} />}
      {disabled.length > 0 && <Collapsible>
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" size="sm"><ChevronDown data-icon="inline-start" />另有 {disabled.length} 个未启用</Button>
        </CollapsibleTrigger>
        <CollapsibleContent><McpTable items={disabled} /></CollapsibleContent>
      </Collapsible>}
    </FramePanel>
  </Frame>
}

export function SkillSection({ config }: { config: AcpAgentConfig }) {
  return <Frame spacing="sm">
    <FrameHeader className="gap-3">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <FrameTitle role="heading" aria-level={3}>Skill</FrameTitle>
        <Badge variant="outline" className="tabular-nums">{config.skills.length} 个</Badge>
      </div>
      <FrameDescription>配置来源：{config.skillSource}</FrameDescription>
    </FrameHeader>
    <FramePanel className="flex min-w-0 flex-col gap-3">
      {!config.skillFound
        ? <p className="text-xs leading-5 text-muted-foreground">未找到 Skill 目录。</p>
        : config.skills.length === 0
          ? <p className="text-xs leading-5 text-muted-foreground">这个目录下没有 Skill。</p>
          : <SkillTable items={config.skills} />}
    </FramePanel>
  </Frame>
}

/**
 * 「查看配置」：展示某个 Agent 运行时在这台电脑上的用户级 MCP 与 Skill。
 * 只读；读哪个文件由后端与 Daemon 按预设决定，页面只传预设名。
 */
export function AcpAgentConfigDialog({ revision, hostId, hostName, presetId, presetName, onClose }: {
  revision: string
  hostId: string
  hostName: string
  presetId: string
  presetName: string
  onClose: () => void
}) {
  const [state, setState] = useState<ConfigState>({ loading: true })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setState({ loading: true })
    hostAgentConfig(revision, hostId, presetId).then(
      config => { if (!cancelled) setState({ loading: false, config }) },
      (error: unknown) => { if (!cancelled) setState({ loading: false, error: daemonErrorText(error, '读取配置失败') }) },
    )
    return () => { cancelled = true }
  }, [revision, hostId, presetId, attempt])

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden sm:max-w-[min(44rem,calc(100%-2rem))]">
      <DialogHeader className="shrink-0">
        <DialogTitle>{presetName} 配置</DialogTitle>
        <DialogDescription className="wrap-anywhere">{hostName} · 用户级 MCP 与 Skill</DialogDescription>
      </DialogHeader>
      {/* 正文单独滚动：配置可能很长，标题与关闭按钮要一直够得着。 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain">
        {state.loading && <div role="status" className="flex flex-col gap-3" aria-live="polite">
          <span className="sr-only">正在读取配置…</span>
          {[0, 1, 2].map(item => <Skeleton key={item} className="h-14 w-full" />)}
        </div>}
        {state.error && <Alert variant="destructive">
          <AlertTitle>读取配置失败</AlertTitle>
          <AlertDescription>{state.error}</AlertDescription>
          <AlertAction>
            <Button type="button" variant="outline" size="sm" onClick={() => setAttempt(value => value + 1)}>重试</Button>
          </AlertAction>
        </Alert>}
        {state.config && <>
          <McpSection config={state.config} />
          <SkillSection config={state.config} />
          <p className="text-xs leading-5 text-muted-foreground">
            只展示这台电脑的用户级配置；项目级配置随助手的工作目录而定，不在这里显示。配置里的凭据字段只标记有无，不展示内容。
          </p>
        </>}
      </div>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>关闭</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
