/**
 * 私聊上下文 / FAQ 只读 / 重启后首条 的真机冒烟：真实 Pi + 后台模型，走完整编排（路由→handler→出站过滤），
 * 发送层是 OutboxTransport（只收集，绝不连网关、不发 WeLink）。
 *   npx tsx scripts/pi-dm-smoke.ts
 * 环境变量：SMBOT_LIVE_DIR（取模型配置与 FAQ 的现网目录，默认当前目录）。
 * 临时目录用完即删；模型密钥只在临时目录里存在。
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { OutboxTransport } from "../apps/smbot/src/chat/sender.js"
import { ConfigLoader } from "../apps/smbot/src/config/loader.js"
import { assembleBot } from "../apps/smbot/src/bot/assemble.js"
import type { ParsedInbound } from "../apps/smbot/src/chat/messaging.js"

const repo = path.resolve(process.cwd())
const live = path.resolve(process.env.SMBOT_LIVE_DIR || process.cwd())
const USER = "h00914276"
const base = mkdtempSync(path.join(os.tmpdir(), "smbot-dm-smoke-"))
mkdirSync(path.join(base, "eabot_config"), { recursive: true })
mkdirSync(path.join(base, "data"), { recursive: true })
mkdirSync(path.join(base, "src", "demo"), { recursive: true })
writeFileSync(path.join(base, "src", "demo", "README.md"), "demo workspace\n")
cpSync(path.join(live, "eabot_config", "smbot_models.json"), path.join(base, "eabot_config", "smbot_models.json"))
const faqSrc = path.join(live, "data", "FAQ.md")
if (!existsSync(faqSrc)) throw new Error("现网 data/FAQ.md 不存在")
cpSync(faqSrc, path.join(base, "data", "FAQ.md"))
writeFileSync(path.join(base, "data", "tasks.json"), '{"secret":"SMOKE-SECRET"}')
writeFileSync(path.join(base, "eabot_config", "config.json"), JSON.stringify({
  admin_acct: USER, bot_display_name: "服务经理Bot", bot_mention_names: ["服务经理Bot"], self_sender: "p_smbot",
  dm_whitelist: [USER], group_whitelist: [], enable_intent_router: true, send_chunk_chars: 1200,
  source_repo: path.join(base, "src"), answer_timeout_sec: 240,
}), "utf8")

let seq = 0
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
function makeBot() {
  const loader = new ConfigLoader(base)
  loader.load()
  const outbox = new OutboxTransport(null)
  const bot = assembleBot({
    baseDir: base, loader, transport: outbox, callbackPort: 4181, dataMode: "shared", templateRoot: repo, chunkGapMs: 0, batchDebounceMs: 20,
    env: { SMBOT_PI_PERMISSION_SOURCE: path.join(repo, "node_modules", "pi-permission-system") },
  })
  return { bot, outbox }
}
type B = ReturnType<typeof makeBot>
const texts = (o: B["outbox"]) => o.frames.map((f) => String(f.params.text ?? f.params.replyContent ?? f.params.content ?? "")).filter(Boolean)

async function ask(b: B, text: string): Promise<string> {
  const before = texts(b.outbox).length
  const msg: ParsedInbound = { sender: USER, groupId: "", text, msgId: `smoke${++seq}`, quoted_content: "", senderName: "胡溢洋" }
  const t0 = Date.now()
  await b.bot.orchestrator.safeHandle(msg)
  await b.bot.orchestrator.idle()
  await sleep(50)
  const out = texts(b.outbox).slice(before).join("\n---\n")
  console.log(`\n>>> 用户: ${text}\n<<< (${((Date.now() - t0) / 1000).toFixed(1)}s) ${out}`)
  return out
}

/** SMOKE_TRACE=1：打印本轮 Pi 会话里的工具调用与结果摘要，排查「为什么没读到 FAQ」。 */
function trace(b: B): void {
  if (!process.env.SMOKE_TRACE) return
  const rt = (b.bot.deps.agent.agent as unknown as { runtime: { sessions: Map<string, { messages: Array<{ role: string; content: unknown }> }> } }).runtime
  for (const [id, s] of rt.sessions) {
    for (const m of s.messages.slice(-6)) {
      const parts = Array.isArray(m.content) ? m.content as Array<Record<string, unknown>> : []
      for (const p of parts) {
        if (p.type === "toolCall") console.log(`  [trace ${id.slice(0, 6)}] 调用 ${String(p.name)} ${JSON.stringify(p.arguments)}`)
        if (m.role === "toolResult" && p.type === "text") console.log(`  [trace ${id.slice(0, 6)}] 结果 ${String(p.text).slice(0, 160).replace(/\n/g, " ")}`)
      }
    }
  }
}

const LEAK = /[A-Za-z]:[\\/]|FAQ\.md|工作目录|策略|权限拒绝|读取被|external_directory|permission/i
let failed = 0
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`)
  if (!ok) failed += 1
}

try {
  let b = makeBot()
  await ask(b, "你好，你是谁")
  await ask(b, "你的速度好快啊 你觉得呢")
  const recall = await ask(b, "我刚才给你发了哪些消息呢")
  check("追问「刚才发了哪些消息」能复述", /你是谁|你好/.test(recall) && /速度|好快/.test(recall), recall.slice(0, 80))
  check("追问回复不含路径/权限/策略字样", !LEAK.test(recall))
  check("追问回复不说自己看不到记录", !/无法回看|没有.{0,6}(聊天)?记录|不会保留/.test(recall))

  const faq = await ask(b, "服务经理Bot 支持代码调用链分析吗？")
  trace(b)
  check("FAQ 问题基于 FAQ 回答（含反向调用链/正向执行路径/性能画像）", /调用链/.test(faq) && /(反向|正向|性能画像)/.test(faq), faq.slice(0, 100))
  check("FAQ 回复不含路径/权限/策略字样", !LEAK.test(faq))
  b.bot.close()

  // 模拟重启：同一个 baseDir 重新装配（会话库里还留着旧会话 ID，Pi 内存会话已丢）
  b = makeBot()
  const first = await ask(b, "我之前都问过你什么问题")
  check("重启后第一条不失败", Boolean(first) && !/抱歉.*(超时|未能)|处理超时/.test(first), first.slice(0, 80))
  check("重启后仍能依据落盘记录复述", /你是谁|调用链|速度/.test(first))
  check("重启后回复不含路径/权限字样", !LEAK.test(first))
  b.bot.close()
} finally {
  rmSync(base, { recursive: true, force: true })
}
console.log(failed ? `\n${failed} 项未通过` : "\n全部通过")
process.exit(failed ? 1 : 0)