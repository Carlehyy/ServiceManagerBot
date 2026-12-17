import { useId, useState, type ReactNode } from 'react'
import { Check, ChevronDown, CircleAlert, Copy, ShieldCheck } from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Badge } from '@/components/reui/badge'
import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Separator } from '@/components/ui/separator'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { copyText } from '@/lib/clipboard'
import {
  authorizeCommand, fingerprintCommand, LINUX_SSH_SERVER_COMMANDS, sshTroubleshooting, windowsSshServerCommand,
} from './sshKeyGuide'
import { hostTargetText, type AcpHostInput, type AcpHostOs } from './acpWorkspace'

/** 复制结束后的回调：成功传 true，失败传 false，由对话框决定怎么提示。 */
export type CopyReporter = (ok: boolean) => void

const OS_NAME: Record<AcpHostOs, string> = { windows: 'Windows', linux: 'Linux' }

interface StepProps {
  host: AcpHostInput
  publicKey: string
  /** 用户当前选中的目标系统，决定给哪一套说明；与主机登记的系统可以不同。 */
  os: AcpHostOs
  onCopy: CopyReporter
}

function useCopy(onCopy: CopyReporter) {
  const [copied, setCopied] = useState('')
  const copy = async (text: string) => {
    const ok = await copyText(text)
    setCopied(ok ? text : '')
    onCopy(ok)
  }
  return { done: (text: string) => copied === text, copy }
}

/** 点一下整段选中，复制按钮不可用时可以按 Ctrl+C；拖动只选一部分时不打扰。 */
function selectWholeBlock(node: HTMLElement) {
  const selection = window.getSelection()
  if (selection?.isCollapsed) selection.selectAllChildren(node)
}

/**
 * 一段可复制的命令。代码块只占固定高度、内部滚动，几十行的命令不会把后面的步骤挤出对话框。
 * 不用 Textarea：它会随内容长高，而且字号与高度由组件风格拥有，这里需要小一号的等宽字。
 */
export function SshCommandBlock({ value, ariaLabel, onCopy }: { value: string; ariaLabel: string; onCopy: CopyReporter }) {
  const { done, copy } = useCopy(onCopy)
  const isDone = done(value)
  return <div className="flex w-full min-w-0 flex-col gap-2">
    {/* group 而不是 region：一页里有好几段命令，不都登记成地标。 */}
    <pre data-slot="ssh-command" role="group" tabIndex={0} aria-label={ariaLabel}
      onClick={event => selectWholeBlock(event.currentTarget)} onFocus={event => selectWholeBlock(event.currentTarget)}
      className="max-h-56 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50">
      {value}
    </pre>
    <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => void copy(value)}>
      {isDone ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{isDone ? '已复制' : '复制命令'}
    </Button>
  </div>
}

function Help({ title, children }: { title: string; children: ReactNode }) {
  return <Collapsible className="group flex flex-col gap-2">
    <CollapsibleTrigger asChild>
      <Button type="button" variant="ghost" size="sm" className="self-start text-muted-foreground">
        <ChevronDown aria-hidden data-icon="inline-start" className="transition-transform group-data-[state=open]:rotate-180" />
        {title}
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent className="flex flex-col gap-2 text-sm text-muted-foreground">{children}</CollapsibleContent>
  </Collapsible>
}

function StepTitle({ step, title }: { step: number; title: string }) {
  return <div className="flex items-center gap-2">
    <Badge variant="outline">第 {step} 步</Badge>
    <h3 className="text-sm font-medium tracking-tight">{title}</h3>
  </div>
}

export function SshFingerprintHelp({ os, onCopy }: { os: AcpHostOs; onCopy: CopyReporter }) {
  return <>
    <p>主机指纹相当于目标电脑的身份码。在目标电脑上执行下面这条命令，输出里以 SHA256: 开头的那一串，与平台上显示的指纹逐字核对。一致就可以点「确认指纹并信任」；不一致请不要信任，点「稍后设置」并联系管理员。</p>
    <SshCommandBlock value={fingerprintCommand(os)} ariaLabel="查看主机指纹的命令" onCopy={onCopy} />
  </>
}

export function SshServerHelp({ os, port, onCopy }: { os: AcpHostOs; port: number; onCopy: CopyReporter }) {
  return os === 'windows' ? <>
    <p>Windows 默认没有开启。检查连接提示连不上时，在目标电脑上右键开始按钮，选「终端(管理员)」，执行下面这段。它会安装并启动 Windows 自带的 OpenSSH 服务端，需要联网，可能要几分钟。</p>
    <p>这一步会修改系统设置。执行后最后一行显示 Running 就说明已开启；如果报错，把报错内容发给管理员。开启后把第 1 步的命令再执行一次。</p>
    {port !== 22 && <p className="wrap-anywhere">平台登记的端口是 {port}：下面只放行这个端口，SSH 服务本身也要改成监听 {port}（C:\ProgramData\ssh\sshd_config 里的 Port），这一步请让管理员处理。</p>}
    <SshCommandBlock value={windowsSshServerCommand(port)} ariaLabel="开启 SSH 服务的命令" onCopy={onCopy} />
  </> : <>
    <p>多数 Linux 已经开启。没有的话，按目标电脑的系统执行对应的一行（需要输入管理员密码）：</p>
    {LINUX_SSH_SERVER_COMMANDS.map(item => <div key={item.label} className="flex w-full min-w-0 flex-col gap-1.5">
      <p className="text-xs">{item.label}</p>
      <SshCommandBlock value={item.command} ariaLabel={`开启 SSH 服务的命令（${item.label}）`} onCopy={onCopy} />
    </div>)}
  </>
}

/** 折叠区「这条命令会做什么？」的内容：粘贴一段命令进管理员窗口之前，让用户知道它动了什么。说法要和命令实际做的事一致，不夸大也不说满。 */
export function SshCommandExplainer({ os }: { os: AcpHostOs }) {
  return <ul className="flex list-disc flex-col gap-1.5 pl-5">
    <li>创建缺少的 SSH 目录，把平台的公钥追加到当前账号的 SSH 授权名单（authorized_keys）；已经有同一条公钥时不会重复写。</li>
    {os === 'windows' ? <>
      <li>当前账号是管理员时，还会写入 Windows 的管理员公钥文件，并限制为只有管理员和系统可以读写，因为 Windows 只认这个文件。</li>
      <li>当前账号不是管理员时，不改动任何文件的权限。</li>
    </> : <>
      <li>把 ~/.ssh 目录和 authorized_keys 的权限收紧为只有本账号可以读写（700 与 600），这是 SSH 服务的要求；系统启用了 SELinux 时，再把这两处的默认安全标记恢复一遍。</li>
    </>}
    <li>除此之外不改动目标电脑上的内容。平台只保存对应的私钥，私钥不会离开平台服务器；公钥只用于授权本服务连接这个账号。</li>
  </ul>
}

export function SshTroubleshootingList({ host, os, message }: { host: AcpHostInput; os: AcpHostOs; message?: string }) {
  const list = sshTroubleshooting(os, message)
  const related = Boolean(message) && list[0]!.related
  return <div className="flex w-full min-w-0 flex-col gap-3">
    {(related ? list.slice(0, 1) : list).map(item => <div key={item.title} className="flex flex-col gap-0.5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">{item.title}</span>
        {item.related && <Badge variant="warning-light">可能是这个原因</Badge>}
      </div>
      <p>{item.detail}</p>
    </div>)}
    {related && <p className="text-xs">其他情况见第 2 步里的「检查失败？常见原因」。</p>}
  </div>
}

export function SshPublicKeyField({ publicKey, onCopy }: { publicKey: string; onCopy: CopyReporter }) {
  const id = useId()
  const { done, copy } = useCopy(onCopy)
  const isDone = done(publicKey)
  return <div className="flex w-full min-w-0 flex-col gap-2">
    <Field>
      <FieldLabel htmlFor={id}>服务公钥</FieldLabel>
      <Textarea id={id} readOnly value={publicKey} onFocus={event => event.currentTarget.select()} spellCheck={false}
        className="font-mono leading-5 wrap-anywhere" />
      <FieldDescription className="wrap-anywhere">Windows 普通账号：%USERPROFILE%\.ssh\authorized_keys；管理员账号：C:\ProgramData\ssh\administrators_authorized_keys，且只允许 Administrators 与 SYSTEM 访问。Linux：~/.ssh/authorized_keys，权限 600。</FieldDescription>
    </Field>
    <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => void copy(publicKey)}>
      {isDone ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}{isDone ? '已复制' : '复制公钥'}
    </Button>
  </div>
}

function DoneHint() {
  return <p className="text-xs text-muted-foreground">执行后最后一行显示「已完成」就说明公钥配置好了。出现黄色「警告」时，先按警告里的提示处理。命令只在文件末尾追加这一条公钥，重复执行也不会有影响。粘贴时如果窗口询问是否粘贴多行内容，选「粘贴」或「仍然粘贴」。</p>
}

/** 第 1 步某个系统下的正文。拼不出命令时整段说明一起换掉：不能一边让用户“粘贴下面的命令”，一边只给一把公钥。 */
function InstallBody({ os, account, port, publicKey, onCopy }: { os: AcpHostOs; account: string; port: number } & Pick<StepProps, 'publicKey' | 'onCopy'>) {
  const command = authorizeCommand(os, publicKey)
  return <>
    {command ? <>
      <p className="text-muted-foreground">{os === 'windows'
        ? `在目标电脑上用 ${account} 账号登录，打开 PowerShell（在开始按钮上点右键，选「终端」或「Windows PowerShell」；如果打开的是「命令提示符」，先输入 powershell 回车），把下面的命令整段粘贴进去并回车。`
        : `在目标电脑上用 ${account} 账号登录，打开终端（命令适用于 bash 和 zsh），把下面的命令整段粘贴进去并回车。`}</p>
      <SshCommandBlock value={command} ariaLabel="第 1 步要执行的命令" onCopy={onCopy} />
      <DoneHint />
    </> : <p className="text-muted-foreground">平台没能生成可直接执行的命令。请把下面的公钥交给这台电脑的管理员，按说明加入 {account} 账号的公钥文件；配置好后点右下角的「已执行，检查连接」。</p>}
    {command ? null : <SshPublicKeyField publicKey={publicKey} onCopy={onCopy} />}
    <Help title="目标电脑还没开启 SSH 服务？"><SshServerHelp os={os} port={port} onCopy={onCopy} /></Help>
    {command && <Help title="这条命令会做什么？"><SshCommandExplainer os={os} /></Help>}
  </>
}

function SshKeyInstallStep({ host, publicKey, os, onOsChange, onCopy }: StepProps & { onOsChange: (os: AcpHostOs) => void }) {
  const account = host.target.split('@')[0]
  const port = host.port ?? 22
  return <section className="flex min-w-0 flex-col gap-3">
    <StepTitle step={1} title="在目标电脑上执行命令" />
    <Tabs value={os} onValueChange={value => onOsChange(value as AcpHostOs)}>
      <TabsList aria-label="目标电脑的操作系统">
        <TabsTrigger value="windows">Windows</TabsTrigger>
        <TabsTrigger value="linux">Linux</TabsTrigger>
      </TabsList>
      <TabsContent value="windows" className="flex flex-col gap-3">
        <InstallBody os="windows" account={account} port={port} publicKey={publicKey} onCopy={onCopy} />
      </TabsContent>
      <TabsContent value="linux" className="flex flex-col gap-3">
        <InstallBody os="linux" account={account} port={port} publicKey={publicKey} onCopy={onCopy} />
      </TabsContent>
    </Tabs>
  </section>
}

function SshCheckStep({ host, publicKey, os, onCopy }: StepProps) {
  return <section className="flex min-w-0 flex-col gap-3">
    <StepTitle step={2} title="回到这里检查连接" />
    {/* 平台按主机登记的系统去检查。用户切到另一个系统的页签看过做法后，这里要提醒他先改登记，否则检查结果对不上。 */}
    {os !== host.os && <Alert variant="warning">
      <CircleAlert />
      <AlertTitle>检查连接按登记的操作系统进行</AlertTitle>
      <AlertDescription>这台主机登记的是 {OS_NAME[host.os]}，上面显示的是 {OS_NAME[os]} 的做法。目标电脑确实是 {OS_NAME[os]} 的话，点「稍后设置」，把主机的操作系统改成 {OS_NAME[os]}，再回来设置。</AlertDescription>
    </Alert>}
    <p className="text-muted-foreground">命令执行完，点右下角的「已执行，检查连接」，平台会连接一次 {hostTargetText(host)}。第一次连接需要核对「主机指纹」，核对通过就全部完成。</p>
    <Help title="怎么核对主机指纹？"><SshFingerprintHelp os={os} onCopy={onCopy} /></Help>
    <Help title="检查失败？常见原因"><SshTroubleshootingList host={host} os={os} /></Help>
    <Help title="只想复制公钥，自己配置"><SshPublicKeyField publicKey={publicKey} onCopy={onCopy} /></Help>
  </section>
}

export function SshSetupSteps(props: StepProps & { onOsChange: (os: AcpHostOs) => void }) {
  return <>
    <SshKeyInstallStep {...props} />
    <Separator />
    <SshCheckStep {...props} />
  </>
}

/** 第一次连接：显示指纹，并给出在目标电脑上核对指纹的办法。 */
export function SshTrustNotice({ os, fingerprint, onCopy }: { os: AcpHostOs; fingerprint: string; onCopy: CopyReporter }) {
  return <Alert variant="warning">
    <ShieldCheck />
    <AlertTitle>首次连接需要确认主机指纹</AlertTitle>
    <AlertDescription className="justify-items-stretch gap-2">
      <p>指纹是目标电脑的身份码，核对后平台会固定信任它，以后连接不会再问。按下面的办法核对，一致才继续；对不上请不要信任，点「稍后设置」并联系管理员。</p>
      <code className="block font-mono text-xs leading-5 wrap-anywhere">{fingerprint}</code>
      <SshFingerprintHelp os={os} onCopy={onCopy} />
    </AlertDescription>
  </Alert>
}

/**
 * 检查失败：报错原文，加上与之对应的一条原因。传了 host 才给排查建议。
 * 最可能的原因是 SSH 服务没开启时，把开启方法直接放到原因下面（默认收起，内容与第 1 步的折叠说明相同），不用再回上面找。
 */
export function SshFailureNotice({ host, os, message, onCopy }: {
  host?: AcpHostInput; os: AcpHostOs; message: string; onCopy?: CopyReporter
}) {
  const likely = sshTroubleshooting(os, message)[0]!
  const serverHelp = host && onCopy && likely.related && likely.server
    ? <Help title="目标电脑还没开启 SSH 服务？"><SshServerHelp os={os} port={host.port ?? 22} onCopy={onCopy} /></Help>
    : null
  return <div className="flex w-full min-w-0 flex-col gap-3 text-muted-foreground">
    <Alert variant="destructive">
      <CircleAlert />
      <AlertTitle>SSH 设置未完成</AlertTitle>
      <AlertDescription className="wrap-anywhere"><p>{message}</p></AlertDescription>
    </Alert>
    {host && <SshTroubleshootingList host={host} os={os} message={message} />}
    {serverHelp}
  </div>
}
