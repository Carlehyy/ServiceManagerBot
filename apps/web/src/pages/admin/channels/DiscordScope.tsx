import { Field, FieldDescription, FieldLabel } from '@/components/ui/field'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'

type Config = Record<string, string>

export function DiscordScope({ config, disabled, onChange }: {
  config: Config
  disabled: boolean
  onChange(config: Config): void
}) {
  const all = config.allowAllChannels === 'true'
  function ids(key: 'channelIds' | 'userIds', label: string, hint: string) {
    return <Field>
      <FieldLabel htmlFor={'discord-' + key}>{label}</FieldLabel>
      <Textarea id={'discord-' + key} disabled={disabled} maxLength={4096} autoComplete="off"
        placeholder="多个数字 ID 用逗号或换行分隔" value={config[key] ?? ''}
        onChange={e => onChange({ ...config, [key]: e.target.value })} />
      <FieldDescription>{hint}</FieldDescription>
    </Field>
  }
  return <>
    <Field orientation="horizontal">
      <FieldLabel htmlFor="discord-all">允许所有可访问频道</FieldLabel>
      <Switch id="discord-all" checked={all} disabled={disabled}
        onCheckedChange={value => onChange({ ...config, allowAllChannels: String(value) })} />
    </Field>
    {!all && ids('channelIds', '允许的频道 ID', '可填频道或已有线程的 ID。留空不接收服务器消息。')}
    {ids('userIds', '允许私聊的用户 ID', '留空不接收私聊。服务器内仅响应直接 @ 机器人的消息。')}
  </>
}
