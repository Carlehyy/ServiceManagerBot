import { z } from "zod"
import { mask, type Evidence, type Source } from "./sources.js"
import { candidateSignals, categories } from "./models.js"
import type { Candidate } from "./diagnosis.js"

export type Context = {
  // Local-only references, never copied into semanticData.
  slowerPeers?: string[]
  draft?: { body: string; evidence: string }
  indicators?: string[]
  constraints?: string[]
  identities: string[]
  previous?: Pick<Evidence, "question" | "answer">[]
  checks?: string[]
  observations?: import("./checks.js").Observation[]
}

const hidden = "（敏感内容已隐藏）"
export const visibleField = (t?: string) =>
  !!t?.trim() && t.trim().normalize("NFKC") !== hidden.normalize("NFKC")

// One alias table per call. Redact before clipping so a partial credential
// can't survive truncation, and preserve line breaks for format checks.
export function redactor(identities: string[] = []) {
  const names = [...new Set(identities.filter(Boolean))].sort((a, b) => b.length - a.length)
  const patterns = names.map(
    (name) => new RegExp(name.normalize("NFKC").replace(/[.*+?^$\x7b\x7d()|[\]\\]/g, "\\$&"), "gi"),
  )
  const aliases = new Map<string, string>()
  const files = new Map<string, string>()
  return (value: string) => {
    if (value === hidden || value.length > 128000) return hidden
    let text = value.normalize("NFKC").replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, "")
    if (
      mask(text) === hidden ||
      /(?:private key|bearer\s+|验证码|身份证号|银行卡号|凭证|签名密钥|密钥|口令|密码|令牌|passphrase|password|auth(?:orization)?|session(?:id)?|secret|api[ _-]?key|cookie|token)["']?\s*(?:[=:为是]|\s+)\s*\S|(?:ssh-rsa|ssh-ed25519)\s|data:[^,]+;base64,/i.test(
        text,
      )
    )
      return hidden
    text = text
      .replace(/\b(?:gh[pousr]_|github_pat_|xox[baprs]-|AKIA|sk-|eyJ)[\w.-]{8,}/gi, "〔凭证〕")
      .replace(/(?:\+?86[- ]?)?1[3-9]\d(?:[ -]?\d){8}|\d{6}(?:19|20)\d{9}[\dXx]/g, "〔个人信息〕")
      .replace(/\b(?:https?|ftp|file|wss?|smb):\/\/[^\s\u4e00-\u9fff,;)\]<>]+/gi, "〔地址〕")
      .replace(
        /(^|[^\w./\\@-])([\w\p{L}.-]{1,160}\.(?:txt|csv|md|json|pdf|docx?|xlsx?|pptx?|zip|log|jpe?g|png|tsv|yaml|yml|xml|html?))(?=$|[^\w./\\@-])/giu,
        (_, lead: string, name: string) => {
          if (!files.has(name)) files.set(name, "〔文件名" + (files.size + 1) + "〕")
          return lead + files.get(name)
        },
      )
      .replace(/[\w.+%-]{1,128}@[\w.-]+|@[\w.-]+/g, "〔账号〕")
      .replace(
        /(?:[A-Za-z]:[\\/]|\\\\|\.{0,2}\/)(?:[^\s"'()<>|,;，。\]\n\\/]+[\\/])*[^\s"'()<>|,;，。\]\n\\/]*/gu,
        "〔路径〕",
      )
      .replace(
        /\b(?:[\w-]{1,63}\.){1,12}[a-z]{2,}\b(?::\d+)?|\b(?:\d{1,3}\.){3}\d{1,3}\b(?::\d+)?|(?:[a-f\d]{0,4}:){2,7}[a-f\d]{0,4}/gi,
        "〔地址〕",
      )
      .replace(/(?:issue\s*)?#\s*(\d+)/gi, (_, n: string) => {
        if (!aliases.has(n)) aliases.set(n, "〔事项" + (aliases.size + 1) + "〕")
        return aliases.get(n)!
      })
      .replace(/\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi, "〔UUID〕")
      .replace(/[a-f\d]{64}/gi, "〔校验值〕")
      .replace(/\|[a-f\d]{12}(?=\r?\n|$)/gi, "|〔十六进制串〕")
      .replace(
        /(?:\+?\d[ -]?){8,}\d[Xx]?|\b[a-z]\d{5,}\b|[\da-f]{8,}|[\w-]{18,}|\b(?=[\w-]{0,17}\d)(?=[\w-]{0,17}[a-z])[\w-]{6,}\b/gi,
        "〔标识〕",
      )
      .replace(
        /(?:联系人|姓名|工号|账号|住址|家庭地址|收件人|手机号|用户名|我叫)\s*[:=为是]?\s*[^,;。\n\s〔〕]+/gu,
        "〔个人信息〕",
      )
    for (const pattern of patterns) text = text.replaceAll(pattern, "〔成员〕")
    return text
  }
}
const clean = (s: string) => redactor()(s)
const safe = (max: number) =>
  z
    .string()
    .max(max)
    .refine((t) => clean(t) === t)
export const semanticRequest = z
  .strictObject({
    kind: z.literal("semantic"),
    source: z.enum(["超级助理", "数字员工", "事件中枢"]),
    material: z.strictObject({
      question: safe(3000),
      answer: safe(3000),
      receipt: safe(1500),
      steps: safe(4000).optional(),
    }),
    candidates: z
      .array(
        z.strictObject({
          index: z.int().min(1).max(8),
          category: z.enum(categories),
          scene: safe(100),
          title: safe(180),
          change: z.literal("已登记改动").optional(),
          expected: safe(320).optional(),
        }),
      )
      .max(8),
  })
  .refine((d) => [d.material.question, d.material.answer].some(visibleField))

export function semanticData(source: Source, e: Evidence, list: Candidate[], context: Context) {
  const redact = redactor(context.identities)
  function text(t: string, n: number) {
    const s = redact(t)
    return s.length <= n ? s : s.slice(0, n / 2 - 8) + "...省略..." + s.slice(-n / 2)
  }
  const question = text(e.question, 3000),
    answer = text(context.draft?.body ?? e.answer, 3000)
  const receipt = text(
    [
      e.receipt.replace(/完成 (\d+)\/(\d+)(?= · |$)/, "完成 $1 项，共 $2 项"),
      ...(e.receipt.trim() && answer && !visibleField(answer)
        ? ["本轮答复已遮盖，无法核实其内容，执行状态不能证明交付结果。"]
        : []),
      ...(context.checks ?? []),
      ...(context.draft ? ["另列依据（不计入正文）：" + text(context.draft.evidence, 400)] : []),
    ].join("\n"),
    1500,
  )
  const trail = e.steps
    ?.replace(/(^|\n)\d{4}-\d\d-\d\dT[\d:.]+Z /g, "$1")
    .replace(/\{[^{}\n]*\}/g, "〔结构数据省略〕")
  const steps = redact(
    [
      trail && text(trail, 2400),
      context.previous?.length ? "仅附部分历史，不代表会话起点。" : undefined,
      ...(context.previous ?? [])
        .slice(-2)
        .map(
          (p, i) =>
            "最近片段" + (i + 1) + "提问：" + text(p.question, 300) + "\n此前回复：" + text(p.answer, 440),
        ),
    ]
      .filter(Boolean)
      .join("\n"),
  )
  return semanticRequest.parse({
    kind: "semantic",
    source,
    material: {
      question: visibleField(question) ? question : "",
      answer: visibleField(answer) ? answer : "",
      receipt: visibleField(receipt) ? receipt : "",
      steps: visibleField(steps) ? steps : undefined,
    },
    candidates: list.map((c, i) => ({
      index: i + 1,
      category: c.category,
      scene: text(c.scene, 100),
      title: text(c.title, 180),
      change: c.change ? "已登记改动" : undefined,
      expected: c.expected ? candidateSignals(c).expected : undefined,
    })),
  })
}
