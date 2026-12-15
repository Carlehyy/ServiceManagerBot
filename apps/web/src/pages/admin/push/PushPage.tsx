/**
 * 消息推送独立页（/push）：工作台首屏即编辑区。
 *
 * 两个 Tab：发送（员工目录检索 → 富文本 → 服务端纯文本预览 → 确认发送）与推送密钥
 * （仅当前登录账号自己的密钥签发 / 调整 / 撤销）。收件人一律来自在线员工目录
 * （只返回在职人员），不读取也不混用机器人访问名单（Bot ACL）。
 */
import { KeyRound, Send } from 'lucide-react'
import { PageHead } from '@/components/layout'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { PushComposeTab } from './ComposeTab'
import { PushKeysTab } from './KeysTab'

export function PushPage() {
  return <>
    <PageHead title="消息推送" desc="从在线员工目录检索在职收件人，富文本编写并确认发送" />
    <Tabs defaultValue="compose">
      <TabsList className="w-full sm:w-fit">
        <TabsTrigger value="compose"><Send />发送</TabsTrigger>
        <TabsTrigger value="keys"><KeyRound />推送密钥</TabsTrigger>
      </TabsList>
      <TabsContent value="compose" className="mt-5"><PushComposeTab /></TabsContent>
      <TabsContent value="keys" className="mt-5"><PushKeysTab /></TabsContent>
    </Tabs>
  </>
}
