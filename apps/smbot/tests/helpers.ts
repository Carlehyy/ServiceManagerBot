/** 端到端测试夹具：临时仓库根 + 真实模板 + FakeAgent + OutboxTransport（绝不连网关）。 */
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ConfigLoader } from "../src/config/loader.js"
import { OutboxTransport } from "../src/chat/sender.js"
import { FakeAgent } from "../src/agent/index.js"
import { assembleBot } from "../src/bot/assemble.js"
import type { ParsedInbound } from "../src/chat/messaging.js"
import type { CodeHubPort } from "../src/features/mr-review/codehub.js"

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..")
export const ADMIN = "h00914276"
export const USER = "z00100001"
export const GID = "1022664912033419453"
export const MR_GID = "2033775023144520564"

export const BASE_CONFIG = {
  admin_acct: ADMIN,
  bot_display_name: "服务经理Bot",
  bot_mention_names: ["服务经理Bot"],
  self_sender: "p_smbot",
  dm_whitelist: [ADMIN, USER],
  group_whitelist: [GID, MR_GID],
  group_behaviors: { [MR_GID]: "mr_review" },
  schedule_allowed: [ADMIN],
  mr_progress_allowed: [ADMIN],
  enable_intent_router: true,
  send_chunk_chars: 1200,
}

export function makeBot(opts: { config?: Record<string, unknown>; reply?: (prompt: string, key: string) => string | Promise<string>; codehub?: CodeHubPort; now?: () => number } = {}) {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), "smbot-e2e-"))
  mkdirSync(path.join(baseDir, "eabot_config"), { recursive: true })
  writeFileSync(path.join(baseDir, "eabot_config", "config.json"), JSON.stringify({ ...BASE_CONFIG, ...(opts.config ?? {}) }), "utf8")
  const loader = new ConfigLoader(baseDir)
  loader.load()
  const outbox = new OutboxTransport(null)
  const agent = new FakeAgent(opts.reply ?? (() => "默认回答"))
  const codehub: CodeHubPort = opts.codehub ?? {
    checkAccess: async () => "ok",
    fetchOpenIssues: async () => [],
    executeOutput: async () => ({ note: false, discussion: false, notify: false }),
  }
  const bot = assembleBot({
    baseDir, loader, transport: outbox, callbackPort: 4181, env: {}, agent, codehub, now: opts.now,
    dataMode: "isolated", templateRoot: REPO_ROOT, chunkGapMs: 0, batchDebounceMs: 20,
  })
  return { bot, outbox, agent, baseDir, loader }
}

let seq = 0
export function msg(p: Partial<ParsedInbound>): ParsedInbound {
  return { sender: USER, groupId: "", text: "", msgId: `m${++seq}`, quoted_content: "", senderName: "张三", ...p }
}
