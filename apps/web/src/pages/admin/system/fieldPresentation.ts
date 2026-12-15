import type { FieldMeta } from '@/lib/botConfig'

/**
 * 07 系统配置：字段行的纯展示函数（无副作用、不发请求）。
 * 只整理 GET /api/admin/config 已返回的字段元数据与说明文案，不新增字段、不造数据。
 */

/** 层级徽标：沿用字段 meta 的既有判定（L0 或不可热加载即需重启），仅文案与配色对齐设计稿。 */
export function layerBadge(meta: Pick<FieldMeta, 'layer' | 'hotReload'>): { label: string; variant: 'warning' | 'info' } {
  if (meta.layer === 'L0' || !meta.hotReload) return { label: 'L0 需重启', variant: 'warning' }
  return { label: `${meta.layer} · 热加载`, variant: 'info' }
}

/** 成对括号：左括号 → 右括号。括号内的分隔符不作为切分点。 */
const BRACKET_PAIRS: Record<string, string> = {
  '（': '）', '(': ')', '「': '」', '『': '』', '【': '】', '《': '》', '〔': '〕',
}
const BRACKET_CLOSERS = new Set(Object.values(BRACKET_PAIRS))

/**
 * 把字段说明拆成「主句 + 补充」两级，对应设计稿里的标题行与灰色说明行。
 * 只在括号外的第一个分隔符（；;。）处切分；原文一字不改，lead 与 rest 即全文。
 */
export function splitFieldDescription(desc?: string | null): { lead: string; rest: string } {
  const text = (desc ?? '').trim()
  if (!text) return { lead: '', rest: '' }
  const stack: string[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const closer = BRACKET_PAIRS[ch]
    if (closer) { stack.push(closer); continue }
    if (BRACKET_CLOSERS.has(ch)) {
      if (stack[stack.length - 1] === ch) stack.pop()
      continue
    }
    if (!stack.length && (ch === '；' || ch === ';' || ch === '。')) {
      return { lead: text.slice(0, i).trim(), rest: text.slice(i + 1).trim() }
    }
  }
  return { lead: text, rest: '' }
}
