import { Copy } from 'lucide-react'
import { QRCodeSVG } from 'qrcode.react'
import { toast } from 'sonner'
import { DialogContent } from '@/components/dialog-content'
import { Alert, AlertDescription, AlertTitle } from '@/components/reui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { copyText } from '@/lib/clipboard'
import { mobileLink } from '@/lib/mobile-access'

export function RemoteAccessDialog({ origin, trigger, close }: {
  origin?: string | null
  trigger: HTMLButtonElement | null
  close: () => void
}) {
  const link = mobileLink(origin, window.location)
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="sm:max-w-sm" returnFocusTo={() => trigger}>
      <DialogHeader>
        <DialogTitle>远程控制</DialogTitle>
        <DialogDescription>{!link
          ? '使用手机流量访问需要平台的公网 HTTPS 地址。'
          : link.hash
          ? '用手机扫码，输入同一账号和密码后继续当前对话。'
          : '用手机扫码，输入平台账号和密码后打开数字员工。'}</DialogDescription>
      </DialogHeader>
      {link ? <>
        <div className="flex min-w-0 flex-col items-center gap-2">
          <QRCodeSVG title="手机登录二维码" value={link.href} size={224} level="M" marginSize={4} className="max-w-full" />
          <p className="max-w-full text-center text-sm break-all text-muted-foreground">{link.host}</p>
        </div>
        <DialogFooter>
          <Button type="button" className="w-full" onClick={async () => {
            if (await copyText(link.href)) toast.success('已复制手机登录链接')
            else toast.error('复制失败，请用手机扫码')
          }}><Copy aria-hidden />复制链接</Button>
        </DialogFooter>
      </> : <Alert variant="warning">
        <AlertTitle>暂无可用的手机访问地址</AlertTitle>
        <AlertDescription>{origin === null
          ? '手机访问地址配置无效，请联系管理员更正。'
          : '请从平台公网域名打开此页，或联系管理员配置手机访问地址。'}</AlertDescription>
      </Alert>}
    </DialogContent>
  </Dialog>
}
