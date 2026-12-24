import { useRef, useState } from 'react'
import { Circle, CircleCheck, Upload } from 'lucide-react'
import { SKIN_OPTIONS } from '@/lib/theme'
import { APP_ICON_PRESETS, isAppIconColor, isAppIconPreset } from '../../../../../smbot/src/admin/shared-web-contract'
import { Button } from '@/components/ui/button'
import { FieldError, FieldLegend, FieldSet } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { AppIcon, presetIcons } from './AppIcon'
import type { SharedApp, SharedAppBasics } from './sharedAppsApi'

type IconValue = SharedAppBasics['appIcon']

// 在本机等比缩放，去掉原图元数据。112px 的 RGBA 像素流小于服务端 64 KiB 限制。
async function readIcon(file: File): Promise<IconValue> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
    throw new Error('请选择不超过 5 MB 的 PNG、JPG 或 WebP 图片。')
  }
  const image = await createImageBitmap(file).catch(() => null)
  if (!image) throw new Error('图片无法读取，请换一张图片。')
  try {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 112
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('图片处理失败，请重试。')
    const scale = canvas.width / Math.max(image.width, image.height)
    const width = image.width * scale
    const height = image.height * scale
    ctx.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height)
    const png = canvas.toDataURL('image/png')
    if (!png.startsWith('data:image/png;base64,')) throw new Error('图片处理失败，请重试。')
    return png as IconValue
  } finally { image.close() }
}

export function AppIconPicker({ app, value, color, onChange, busy, setBusy }: {
  app: SharedApp | null; value: IconValue; color: SharedAppBasics['iconColor']
  onChange: (patch: Pick<SharedAppBasics, 'appIcon' | 'iconColor'>) => void
  busy: boolean; setBusy: (busy: boolean) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [error, setError] = useState('')
  const selected = value === undefined ? app?.appIcon : value
  const tone = color === undefined ? app?.iconColor : color
  const canTint = isAppIconPreset(selected) || (!selected && !app?.web?.hasIcon)
  function select(next: IconValue) {
    setError('')
    onChange(isAppIconPreset(next) ? { appIcon: next } : { appIcon: next, iconColor: null })
  }
  async function upload(file: File) {
    setBusy(true)
    try { select(await readIcon(file)) }
    catch (cause) { setError(cause instanceof Error ? cause.message : '图片处理失败，请重试。') }
    finally { setBusy(false) }
  }
  return <FieldSet disabled={busy} className="gap-2">
    <FieldLegend variant="label">应用图标</FieldLegend>
    <div className="flex flex-wrap items-center gap-2">
      <AppIcon app={app} value={value} color={color} />
      <Input type="file" ref={input} className="hidden" aria-label="选择图标文件" accept="image/png,image/jpeg,image/webp"
        onChange={event => {
          const file = event.target.files?.[0]
          event.target.value = ''
          if (file) void upload(file)
        }} />
      <Button type="button" variant="outline" size="sm" onClick={() => input.current?.click()}>
        <Upload data-icon="inline-start" />上传图片
      </Button>
      <Button type="button" variant="ghost" size="sm" disabled={!selected && !tone && !error} onClick={() => select(null)}>恢复默认</Button>
    </div>
    <div className="grid w-fit max-w-full grid-cols-6 gap-1 sm:grid-cols-12">
      {APP_ICON_PRESETS.map(key => {
        const [Icon, label] = presetIcons[key]
        return <Button key={key} type="button" size="icon" variant={selected === key ? 'default' : 'outline'}
          aria-pressed={selected === key} aria-label={label} title={label} onClick={() => select(key)}>
          <Icon aria-hidden />
        </Button>
      })}
    </div>
    {canTint && <div role="group" aria-label="图标颜色" className="flex flex-wrap items-center gap-1">
      <span className="me-1 text-xs text-muted-foreground">图标颜色</span>
      {SKIN_OPTIONS.map(({ value: swatch, label }) => {
        if (!isAppIconColor(swatch)) return null
        const active = tone === swatch
        const Mark = active ? CircleCheck : Circle
        return <Button key={swatch} type="button" size="icon" variant={active ? 'secondary' : 'ghost'}
          aria-pressed={active} aria-label={label} title={label} onClick={() => onChange({ iconColor: swatch })}>
          <Mark aria-hidden data-swatch={swatch} className={active ? undefined : 'fill-current'} />
        </Button>
      })}
      <Button type="button" size="sm" variant={tone ? 'ghost' : 'secondary'} aria-pressed={!tone}
        onClick={() => onChange({ iconColor: null })}>跟随主题</Button>
    </div>}
    {error && <FieldError>{error}</FieldError>}
  </FieldSet>
}
