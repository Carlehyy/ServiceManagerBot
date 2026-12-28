import { useState } from 'react'
import { api, ApiError } from '@/lib/api'
import { DialogContent } from '@/components/dialog-content'
import { Spinner } from '@/components/spinner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Field, FieldLabel, FieldDescription, FieldError } from '@/components/ui/field'
import { Dialog, DialogTitle, DialogHeader, DialogDescription, DialogFooter } from '@/components/ui/dialog'
import { category, type Summary } from './PluginDetails'
import type { Plugins } from '../../../../../smbot/src/integrations/plugins/service'

type Item = ReturnType<Plugins['view']>
type Preview = ReturnType<Plugins['inspect']>
export const pluginRoot = '/api/admin/integrations/plugins'
export const managementRoot = pluginRoot + '/management'
export const typeLabels = {
  http: 'HTTP 工具',
  'http-skill': 'HTTP 工具与技能',
  skill: '技能',
  mcp: 'MCP 工具',
  'mcp-skill': 'MCP 工具与技能',
  builtin: '内置工具',
  octop: 'Octop 适配工具',
}

export function Info({ entry }: { entry: Item | Preview }) {
  const m = entry.manifest
  return (
    <div className="flex min-w-0 flex-col gap-2 text-sm wrap-anywhere">
      {'digest' in entry && (
        <>
          <p>
            {m.name}（{m.id}） · v{m.version} · {category(m)} · {typeLabels[m.kind]}
          </p>
          <p className="text-muted-foreground">{m.description}</p>
        </>
      )}
      {'target' in m && (
        <>
          <p>{entry.host ? entry.label + ' · ' + entry.host : '目标不可用 · ' + m.target}</p>
          {'digest' in entry && (
            <p>
              个人配置 ·{' '}
              {m.fields
                .map((f) =>
                  f.type === 'secret' ? (m.auth.scheme === 'bearer' ? '个人访问令牌' : '个人 API Key') : f.label,
                )
                .join('、')}
            </p>
          )}
          {'digest' in entry &&
            m.tools.map((t) => (
              <p key={t.name} className="text-muted-foreground">
                {t.request.method} {t.request.path} · 发送{' '}
                {[
                  ...Object.keys(t.request.pathParams ?? {}),
                  ...Object.keys(t.request.query ?? {}),
                  ...Object.keys(t.request.body ?? {}),
                ].join('、') || '无参数'}{' '}
                · 返回 {Object.values(t.response.fields).join('、')}
              </p>
            ))}
        </>
      )}
      {'digest' in entry &&
        entry.capabilities.map((t) => (
          <p key={t.name}>
            {t.description !== m.description && t.description + ' · '} {t.effect === 'read' ? '查询' : '写入需确认'}
          </p>
        ))}
      {entry.instructions && (!('target' in m) || 'digest' in entry) && (
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="font-medium">技能内容</h3>
          <p className="whitespace-pre-wrap text-muted-foreground">{entry.instructions}</p>
          {'skill' in m && m.skill.requires.length > 0 && <p>依赖工具 {m.skill.requires.join('、')}</p>}
        </div>
      )}
    </div>
  )
}

type Archive = { archive: string; digest: string }
type Installed = { id: string; manifest: Summary; source: string }
type MarketEntry = Pick<Summary, 'id' | 'version'> & { listed: boolean }

export function marketReleaseImpact(entries: readonly MarketEntry[], id: string) {
  const entry = entries.find(item => item.id === id)
  return entry && {
    currentVersion: entry.version,
    relists: !entry.listed,
  }
}

export function PluginUpload({
  session,
  items,
  marketEntries,
  busy,
  error,
  close,
  save,
}: {
  session: { page: string; revision: number }
  items?: Installed[]
  marketEntries?: readonly MarketEntry[]
  busy: boolean
  error: string
  close: () => void
  save: (archive: Archive, installation?: string) => void
}) {
  const [upload, setUpload] = useState<{ archive: string; preview: Preview }>()
  const [reading, setReading] = useState(false)
  const [problem, setProblem] = useState('')
  const admin = !items
  const existing = items?.find((i) => i.manifest.id === upload?.preview.manifest.id)
  const impact = upload && marketEntries && marketReleaseImpact(marketEntries, upload.preview.manifest.id)
  const conflict =
    existing &&
    (existing.source !== 'personal' || existing.manifest.kind === 'octop' || upload?.preview.manifest.kind === 'octop')
  const pending = busy || reading
  async function inspect(file: File) {
    setUpload(undefined)
    setProblem('')
    setReading(true)
    try {
      if (!file.size || file.size > 262144 || !/\.zip$/i.test(file.name))
        throw new ApiError('请选择不超过 256 KiB 的 ZIP 文件', 400)
      const bytes = new Uint8Array(await file.arrayBuffer())
      let binary = ''
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
      const archive = btoa(binary)
      const { page, revision } = session
      const preview = await api<Preview>('POST', (admin ? managementRoot : pluginRoot) + '/inspect', {
        page,
        revision,
        data: archive,
      })
      setUpload({ archive, preview })
    } catch (e) {
      setProblem(e instanceof ApiError ? e.message : '预检失败，请重新选择文件')
    } finally {
      setReading(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !pending) close()
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{admin ? '发布市场插件' : '上传插件'}</DialogTitle>
          <DialogDescription>
            {admin
              ? '发布后所有成员可在插件市场安装。相同标识的新版本不会自动替换已安装的版本。'
              : '仅本人可用，不会发布到插件市场。上传同一插件的新版本后，可在管理中切换。'}
          </DialogDescription>
        </DialogHeader>
        <Field>
          <FieldLabel htmlFor="plugin-zip">插件包</FieldLabel>
          <Input
            type="file"
            id="plugin-zip"
            accept=".zip"
            disabled={pending}
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void inspect(file)
            }}
          />
          <FieldDescription>支持 v1、v2 格式{!admin && '和已适配的 Octop 官方包'}，ZIP 不超过 256 KiB</FieldDescription>
          {(problem || error || conflict) && (
            <FieldError>{problem || error || '该标识已由其他来源的插件使用，请在原插件中管理版本'}</FieldError>
          )}
        </Field>
        {upload && <Info entry={upload.preview} />}
        {impact && <p className="text-sm text-muted-foreground">
          当前市场版本 v{impact.currentVersion}。{impact.relists ? '此插件已下架，发布新版本会将它重新上架。' : '发布后，新版本会成为市场默认版本。'}
        </p>}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={pending} onClick={close}>
            取消
          </Button>
          <Button
            type="button"
            disabled={pending || !upload || conflict}
            onClick={() => upload && save({ archive: upload.archive, digest: upload.preview.digest }, existing?.id)}
          >
            {pending && <Spinner data-icon="inline-start" />}
            {admin ? (impact?.relists ? '发布并上架' : '发布') : existing ? '添加版本' : '安装'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
