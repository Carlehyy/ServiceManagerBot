/**
 * 模板渲染器（对拍 eabot/template.py）：{{var}} {{var|default}} {{#if}}{{else}}{{/if}}
 * {{#each}}（{{.}} / {{@index}}）{{> partial}}。只做变量查找与真值判断，不求值表达式。
 */

export class TemplateError extends Error {
  constructor(msg: string) {
    super(msg)
    this.name = "TemplateError"
  }
}
export class MissingVariable extends TemplateError {}
export class UnclosedBlock extends TemplateError {}
export class UnknownPartial extends TemplateError {}

type Node =
  | { t: "text"; s: string }
  | { t: "var"; name: string; def?: string }
  | { t: "if"; v: string; then: Node[]; else: Node[]; elseSeen?: boolean }
  | { t: "each"; v: string; body: Node[] }
  | { t: "partial"; name: string }

const TOKEN_RE = /\{\{\s*([^{}]+?)\s*\}\}/g
const MAX_DEPTH = 32

function parse(src: string): Node[] {
  const root: Node[] = []
  const stack: Array<Extract<Node, { t: "if" } | { t: "each" }>> = []
  const containers: Node[][] = []
  let cur = root
  let pos = 0
  for (const m of src.matchAll(TOKEN_RE)) {
    const idx = m.index ?? 0
    if (idx > pos) cur.push({ t: "text", s: src.slice(pos, idx) })
    pos = idx + m[0].length
    const tag = m[1]!
    if (tag.startsWith("#if ")) {
      const node: Node = { t: "if", v: tag.slice(4).trim(), then: [], else: [] }
      cur.push(node); stack.push(node); containers.push(cur); cur = node.then
    } else if (tag === "else") {
      const top = stack[stack.length - 1]
      if (!top || top.t !== "if") throw new UnclosedBlock("{{else}} 出现在 {{#if}} 块之外")
      if (top.elseSeen) throw new UnclosedBlock("{{#if}} 块中出现多个 {{else}}")
      top.elseSeen = true
      cur = top.else
    } else if (tag === "/if" || tag === "/each") {
      const want = tag === "/if" ? "if" : "each"
      const top = stack[stack.length - 1]
      if (!top || top.t !== want) throw new UnclosedBlock(`{{${tag}}} 无对应 {{#${want}}}`)
      stack.pop(); cur = containers.pop()!
    } else if (tag.startsWith("#each ")) {
      const node: Node = { t: "each", v: tag.slice(6).trim(), body: [] }
      cur.push(node); stack.push(node); containers.push(cur); cur = node.body
    } else if (tag.startsWith(">")) {
      cur.push({ t: "partial", name: tag.slice(1).trim() })
    } else if (tag.includes("|")) {
      const i = tag.indexOf("|")
      cur.push({ t: "var", name: tag.slice(0, i).trim(), def: tag.slice(i + 1).trim() })
    } else {
      cur.push({ t: "var", name: tag })
    }
  }
  if (pos < src.length) cur.push({ t: "text", s: src.slice(pos) })
  if (stack.length) throw new UnclosedBlock(`块未闭合: {{#${stack[stack.length - 1]!.t}}}`)
  return root
}

type Frame = Record<string, unknown>

function lookup(stack: Frame[], name: string, tpl: string): unknown {
  for (let i = stack.length - 1; i >= 0; i--) if (name in stack[i]!) return stack[i]![name]
  throw new MissingVariable(`模板 '${tpl}' 引用了未提供的变量 {{${name}}}`)
}

/** Python 真值：空串/空列表/None/False/0 为假。 */
function truthy(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0
  if (v && typeof v === "object") return Object.keys(v).length > 0
  return Boolean(v)
}

function toStr(v: unknown): string {
  if (v === null || v === undefined) return ""
  if (v === true) return "True"
  if (v === false) return "False"
  return String(v)
}

function renderNodes(nodes: Node[], stack: Frame[], partials: Record<string, string> | undefined, tpl: string, depth: number, out: string[]): void {
  for (const n of nodes) {
    if (n.t === "text") out.push(n.s)
    else if (n.t === "var") {
      if (n.name === "." || n.name === "@index") {
        const top = stack[stack.length - 1]!
        if (stack.length < 2 || !(n.name in top)) throw new MissingVariable(`模板 '${tpl}' 中 {{${n.name}}} 出现在循环之外`)
        out.push(toStr(top[n.name]))
        continue
      }
      try {
        out.push(toStr(lookup(stack, n.name, tpl)))
      } catch (e) {
        if (n.def === undefined) throw e
        out.push(n.def)
      }
    } else if (n.t === "if") {
      let cond: unknown = false
      try { cond = lookup(stack, n.v, tpl) } catch { cond = false }
      renderNodes(truthy(cond) ? n.then : n.else, stack, partials, tpl, depth, out)
    } else if (n.t === "each") {
      const items = lookup(stack, n.v, tpl)
      if (!Array.isArray(items)) throw new TemplateError(`模板 '${tpl}' 中 {{#${n.v}}} 不是列表`)
      items.forEach((item, i) => {
        stack.push({ ".": item, "@index": i })
        renderNodes(n.body, stack, partials, tpl, depth, out)
        stack.pop()
      })
    } else {
      if (!partials || !(n.name in partials)) throw new UnknownPartial(`模板 '${tpl}' 引用的片段不存在: {{> ${n.name}}}`)
      if (depth >= MAX_DEPTH) throw new TemplateError(`partial 嵌套超过 ${MAX_DEPTH} 层（疑似循环引用）: ${n.name}`)
      renderNodes(parse(partials[n.name]!), stack, partials, n.name, depth + 1, out)
    }
  }
}

export function render(template: string, ctx: Frame, opts: { partials?: Record<string, string>; name?: string } = {}): string {
  const out: string[] = []
  renderNodes(parse(template), [{ ...ctx }], opts.partials, opts.name ?? "<inline>", 0, out)
  return out.join("")
}

/** Python str.format 子集：{name} 替换，{{ / }} 转义（router.md / *-parse.md 使用）。 */
export function pyFormat(template: string, ctx: Record<string, unknown>): string {
  return template.replace(/\{\{|\}\}|\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (m, name: string | undefined) => {
    if (m === "{{") return "{"
    if (m === "}}") return "}"
    if (!(name! in ctx)) throw new MissingVariable(`format 缺少变量 {${name}}`)
    return toStr(ctx[name!])
  })
}
