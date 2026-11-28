/**
 * 用与现网相同的 chitchat 人设链路，问「你好，介绍一下你自己」，不发 WeLink 消息。
 *   npx tsx scripts/pi-identity-smoke.ts
 */
import path from "node:path"
import {
  PiAgent,
  SdkPiRuntime,
  claimsWeitsmIdentity,
  loadModelConfig,
  preparePiAgentDir,
  resolvePiAgentDir,
} from "../apps/smbot/src/agent/pi/index.js"
import { PromptStore } from "../apps/smbot/src/templates/store.js"

const baseDir = path.resolve(process.env.SMBOT_BASE_DIR || process.cwd())
const cfg = loadModelConfig(baseDir)
const provider = cfg.providers[0]
if (!provider || !cfg.defaultModel) throw new Error("没有模型配置")
const agentDir = resolvePiAgentDir(baseDir)
const env = preparePiAgentDir({ agentDir, cwd: baseDir, extensionSourceDir: path.join(baseDir, "node_modules", "pi-permission-system") })
const prompt = new PromptStore(path.join(baseDir, "prompts")).get("chitchat", {
  question: "你好，介绍一下你自己",
  context: "",
  info_redline: "",
  send_msg_path: "send_msg.py",
  example_account: "h00914276",
})
const rt = new SdkPiRuntime({ cwd: path.join(baseDir, "src"), loadModels: () => cfg, model: cfg.defaultModel })
const agent = new PiAgent({ env, runtime: rt })
const r = await agent.ask(prompt, { chatKey: "chat|dm_h00914276|public|identity-smoke", timeoutSec: 120 })
console.log(`ok=${r.ok} 扩展=${JSON.stringify(rt.loadedExtensions())} yolo=${rt.yoloMode()} error=${r.error || ""}`)
console.log(`回复: ${JSON.stringify(r.text)}`)
agent.close()
if (!r.ok || !r.text) { console.error("对话失败"); process.exit(1) }
if (!r.text.includes("服务经理Bot")) { console.error("回复未自称服务经理Bot"); process.exit(2) }
if (claimsWeitsmIdentity(r.text)) { console.error("回复仍把自身定位成 WeITSM 助手"); process.exit(3) }
console.log("人设校验通过")