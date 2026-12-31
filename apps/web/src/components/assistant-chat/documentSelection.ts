import { MAX_VISUALS, type VisionReceipt } from '../../../../smbot/src/personal-assistant/context'

export type PageText = { page: number; text: string; visual?: true }
export type ReadingMode = 'smart' | 'text' | 'visual'
export type Scan = { texts: string[]; pictures: number[]; failed: number[] }
export type DocumentRef = { id: string; visual?: true; pages?: PageText[] }
export type Selection = DocumentRef & { pending?: boolean; problem?: string; mode?: ReadingMode }

export function pictureCount(list: DocumentRef[]) {
  return list.reduce((n, d) => n + (d.visual ? 1 : d.pages?.filter(p => p.visual).length ?? 0), 0)
}

export function autoSelection(id: string, scan: Scan): Selection {
  const pages = selectPages('1-' + scan.texts.length, scan.texts, scan.pictures)
  const problem = scan.failed.length || !pages.length ? '部分页面无法读取，请选择范围'
    : scan.pictures.length > MAX_VISUALS ? '含 ' + scan.pictures.length + ' 页图像，请分批选页'
    : new TextEncoder().encode(scan.texts.join('\n')).length > 63 * 1024 ? '内容过长，请分批选页' : undefined
  return problem ? { id, problem } : { id, pages }
}

// Reuse only the last visual selection in this room and model configuration.
// Never infer a permission to read additional pages from conversation text.
export function followImages(text: string, receipt: VisionReceipt | undefined, model: string, revision: number) {
  if (!receipt || model !== receipt.model || revision !== receipt.revision ||
      /(?:不要|无需|别|不用)(?:再)?(?:看|读|参考|使用|分析)|新话题|换个话题|创建项目|委派|打开电脑|发送消息/u.test(text)) return []
  if (!/(?:张图|图中|图上|原图|图片|图里|截图|照片|画面|扫描件|第.{1,4}(?:页|张|行|列)|[左右上下](?:上|下)?(?:角|方|边|侧)|中间|框里|红框|角落|编号|序列号|金额|日期栏|页码|印章|签名|手写|上一张|刚才的(?:内容|文件|图|那份|那张)|这张|那张|底部|顶部|页脚|页眉|颜色|明细|图表|表格|再看|放大|(?:那|还有|另外|这个|那个).{0,12}呢[?？]?$|\b(?:image|photo|picture|page|corner|scan|screenshot)\b)/iu.test(text.trim())) return []
  const refs = new Map<string, DocumentRef>()
  for (const { id, page } of receipt.sources) {
    const ref: DocumentRef = refs.get(id) ?? { id }
    if (page) (ref.pages ??= []).push({ page, text: '', visual: true })
    else ref.visual = true
    refs.set(id, ref)
  }
  return Array.from(refs.values())
}

export function selectPages(input: string, pages: string[], pictures: number[] = []): PageText[] {
  const numbers = new Set<number>()
  for (const segment of input.split(/[,，]/)) {
    const match = /^\s*(\d+)\s*(?:[-–]\s*(\d+))?\s*$/.exec(segment)
    if (!match) return []
    const start = Number(match[1])
    const end = Number(match[2] ?? start)
    if (!start || end < start || end > pages.length) return []
    for (let i = start; i <= end; i++) {
      if (!pages[i - 1]?.trim() && !pictures.includes(i)) return []
      numbers.add(i)
    }
  }
  return Array.from(numbers).sort((a,b) => a - b).map(page => ({ page, text: pages[page - 1]!, ...(pictures.includes(page) && { visual: true as const }) }))
}
