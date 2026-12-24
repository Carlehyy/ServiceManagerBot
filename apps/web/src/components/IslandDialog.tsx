import { useEffect, useState } from 'react'
import { Copy } from 'lucide-react'
import { toast } from 'sonner'
import { copyText } from '@/lib/clipboard'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogDescription, DialogTitle, DialogFooter } from '@/components/ui/dialog'
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Skeleton } from '@/components/ui/skeleton'

const targets = {
  'win32-x64': 'Windows x64',
  'darwin-arm64': 'macOS · Apple 芯片',
  'darwin-x64': 'macOS · Intel',
  'linux-x64': 'Linux x64',
}

export function installationCommand(target: string, origin: string, hash: string) {
  if (!Object.hasOwn(targets, target) || typeof hash !== 'string' || !/^https?:\/\/[a-z0-9.:[\]-]+$/i.test(origin) || !/^[a-f0-9]{64}$/.test(hash)) throw Error()
  const base = origin + '/api/island/' + target
  return target === 'win32-x64'
    ? `$f=Join-Path $env:TEMP ([guid]::NewGuid().ToString()+'.ps1'); Invoke-WebRequest -UseBasicParsing '${base}/install.ps1' -OutFile $f; try { if ((Get-FileHash $f -Algorithm SHA256).Hash -ne '${hash}') { throw 'Invalid download' }; powershell.exe -NoProfile -ExecutionPolicy Bypass -File $f '${origin}' } finally { Remove-Item $f }`
    : `(set -e; f=$(mktemp); trap 'rm -f "$f"' EXIT; curl -fsS '${base}/install.sh' -o "$f"; echo '${hash}  '"$f" | shasum -a 256 -c -; sh "$f" '${origin}')`
}

export function IslandDialog({ close, trigger }: { close: () => void; trigger: HTMLButtonElement | null }) {
  const [target, select] = useState(/Mac/.test(navigator.platform) ? 'darwin-arm64' : 'win32-x64')
  const [command, setCommand] = useState<string | null>(null)
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    fetch('/api/island/' + target + '/release.json', { cache: 'no-store', signal: controller.signal })
      .then(response => response.json())
      .then(data => {
        if (data.target !== target) throw Error()
        if (!controller.signal.aborted) setCommand(installationCommand(target, location.origin, data.sha256))
      }).catch(() => { if (!controller.signal.aborted) setCommand('') })
    return () => controller.abort()
  }, [target, attempt])
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto" onCloseAutoFocus={e => { e.preventDefault(); trigger?.focus() }}>
      <DialogHeader>
        <DialogTitle>安装灵动岛屿</DialogTitle>
        <DialogDescription>双击胶囊或标题栏收放，拖到屏幕边缘可吸附。点击 × 只是隐藏，可从系统托盘或菜单栏恢复。</DialogDescription>
      </DialogHeader>
      <Select value={target} onValueChange={value => { setCommand(null); select(value) }}>
        <SelectTrigger aria-label="安装系统" className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          {Object.entries(targets).map(([id, name]) => <SelectItem key={id} value={id}>{name}</SelectItem>)}
        </SelectContent>
      </Select>
      <p className="text-sm text-muted-foreground">
        {target === 'win32-x64' ? '彻底退出后，按 Win 键搜索“SMBot”，或双击桌面上的 SMBot。Windows 默认登录后后台启动，可在托盘菜单中关闭。'
          : target === 'linux-x64' ? '彻底退出后，在应用程序菜单搜索 SMBot。'
            : '彻底退出后，按 ⌘ 空格搜索 SMBot，或在访达按 ⇧⌘G，输入 ~/Applications/SMBot.app 打开。'}
      </p>
      {command === null ? <Skeleton className="h-24" /> : command ? <>
        <p className="text-sm">在能访问此平台的电脑上打开{target === 'win32-x64' ? ' PowerShell' : '终端'}，粘贴命令并运行。请等待安装进度完成，再用平台成员账号登录。</p>
        <Textarea aria-label="安装命令" className="max-h-40" readOnly rows={5} value={command} onFocus={event => event.target.select()} />
        <DialogFooter><Button type="button" onClick={async () => {
          if (await copyText(command)) toast.success('安装命令已复制')
          else toast.error('请选中安装命令手动复制')
        }}><Copy />复制安装命令</Button></DialogFooter>
      </> : <>
        <p role="status">暂时无法获取该系统的安装包，请重试或联系管理员发布安装包。</p>
        <DialogFooter><Button type="button" onClick={() => { setCommand(null); retry(attempt + 1) }}>重试</Button></DialogFooter>
      </>}
    </DialogContent>
  </Dialog>
}
