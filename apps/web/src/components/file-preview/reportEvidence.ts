import type { ReportSource } from '../../../../smbot/src/personal-assistant/report-source'
import type { BriefSource } from '../../../../smbot/src/personal-assistant/references'

export type Evidence = ReportSource & {
  delivery?: { cloud: boolean; steps: number; message: string }
  inputMessage?: string
}

export type EvidenceAccess = {
  load: (signal: AbortSignal) => Promise<Evidence>
  locate?: (source: Evidence) => void
  navigate?: () => void
  brief?: (value: BriefSource) => void
}

// Summary only. Exports never copy the original prompt, paths, IDs or project details.
export function sourceSummary(source: Evidence) {
  const lines: string[] = []
  if (source.question) lines.push('本轮用户输入')
  if (source.file) lines.push('工作文件 · ' + fileLabel(source.file))
  for (const item of source.attachments ?? []) {
    lines.push(item.name + (item.pages?.length ? ' · 用户选取第 ' + item.pages.join('、') + ' 页' : ' · 仅附件信息，未读取正文'))
  }
  if (source.references?.rows.length) lines.push('项目管理 · 当前可见 ' + source.references.rows.length + ' 条记录')
  const brief = source.references?.brief
  if (brief) lines.push(brief.day + (brief.period === 'morning' ? ' 晨报' : ' 晚报') + ' · ' + brief.count + ' 条记录')
  if (source.delivery) lines.push(deliveryLabel(source.delivery))
  if (source.unavailable || !lines.length) lines.push('部分来源不可用或未记录')
  return lines.join(' / ')
}

export function fileLabel(file: NonNullable<Evidence['file']>) {
  return file.name + (file.version ? ' · 第 ' + file.version + ' 版' : '')
}

export function deliveryLabel({ cloud, steps }: NonNullable<Evidence['delivery']>) {
  return (cloud ? '云端交付副本' : '工作空间当前文件，内容可能已变更') +
    (steps ? ' · 本轮记录了 ' + steps + ' 个执行步骤' : '')
}
