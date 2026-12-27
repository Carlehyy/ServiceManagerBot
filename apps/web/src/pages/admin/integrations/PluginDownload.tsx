import { useEffect, useRef, useState } from 'react'
import { ChevronDown, Download } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import type { Summary } from './PluginDetails'
import { pluginRoot } from './PluginUpload'

type Props = {
  plugin: Summary
  source: 'market' | 'management' | { installation: string }
  versions?: string[]
  disabled: boolean
}

export function PluginDownload({ plugin, source, versions = [plugin.version], disabled }: Props) {
  const [pending, setPending] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [])

  async function download(version: string) {
    if (active.current) return
    const request = new AbortController()
    active.current = request
    setPending(true)
    try {
      const key = typeof source === 'string' ? source + '/' + plugin.id : source.installation
      const response = await fetch(pluginRoot + '/' + key + '/download?version=' + encodeURIComponent(version), {
        credentials: 'same-origin',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(30000)]),
      })
      if (response.status === 401) window.dispatchEvent(new Event('smbot:unauthorized'))
      if (!response.ok || response.headers.get('content-type') !== 'application/zip') {
        toast.error(response.status === 404 ? '版本已不可下载，请刷新插件列表' : '下载失败，请刷新后重试')
        return
      }
      const blob = await response.blob()
      if (request.signal.aborted) return
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.download = plugin.id + '-' + version + '.zip'
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 30000)
    } catch {
      if (!request.signal.aborted) toast.error('下载未完成，请检查网络后重试')
    } finally {
      active.current = null
      setPending(false)
    }
  }

  const multiple = versions.length > 1
  const button = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-label={'下载' + plugin.name}
      disabled={disabled || pending}
      onClick={multiple ? undefined : () => void download(versions[0]!)}
    >
      {pending ? (
        <Spinner data-icon="inline-start" aria-label="正在下载" />
      ) : (
        <Download data-icon="inline-start" aria-hidden />
      )}
      下载
      {multiple && <ChevronDown data-icon="inline-end" aria-hidden />}
    </Button>
  )
  if (!multiple) return button
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-max">
        {versions.map((version, index) => (
          <DropdownMenuItem key={version} onSelect={() => void download(version)}>
            v{version}
            {index === 0 && ' · 最新'}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
