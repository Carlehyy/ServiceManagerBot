/**
 * 隔离冒烟：用后台模型配置 + 真实 Pi SDK + 真实 pi-permission-system@0.8.0 跑最小对话，并验证 bash 不可用。
 *
 *   npx tsx scripts/pi-smoke.ts [--seed-preset <apiKey>] [model...]
 *
 * --seed-preset：把预置内网 provider 与密钥写入 eabot_config/smbot_models.json（gitignored）。
 * 不连 WeLink、不占端口；只写 {baseDir}/.smbot-pi-agent 与 temp/。
 */
import { existsSync, mkdirSync, rmSync } from "node:fs"
import path from "node:path"
import {
  PRESET_DEFAULT_MODEL,
  PRESET_PROVIDER,
  PiAgent,
  SdkPiRuntime,
  loadModelConfig,
  normalizeModelConfig,
  preparePiAgentDir,
  resolvePiAgentDir,
  saveModelConfig,
  testProviderConnection,
} from "../apps/smbot/src/agent/pi/index.js"

const baseDir = path.resolve(process.env.SMBOT_BASE_DIR || process.cwd())
const args = process.argv.slice(2)
const seed = args.indexOf("--seed-preset")
if (seed >= 0) {
  const apiKey = args[seed + 1] || ""
  args.splice(seed, 2)
  saveModelConfig(baseDir, normalizeModelConfig({ providers: [{ ...PRESET_PROVIDER, apiKey }], defaultModel: PRESET_DEFAULT_MODEL }))
  console.log("已写入预置 provider（密钥不打印）")
}
const cfg = loadModelConfig(baseDir)
const provider = cfg.providers[0]
if (!provider) throw new Error("没有模型配置，请先在后台保存或加 --seed-preset")
const models = args.length ? args : [cfg.defaultModel?.model ?? provider.models[0]!.id]
const agentDir = resolvePiAgentDir(baseDir)
const ext = path.join(baseDir, "node_modules", "pi-permission-system")
const env = preparePiAgentDir({ agentDir, cwd: baseDir, extensionSourceDir: ext })
console.log(`agentDir=${agentDir} 扩展=${env.version}`)

for (const model of models) {
  const t = await testProviderConnection(provider, model)
  console.log(`[测试连接] ${model}: ${t.ok ? "OK" : "FAIL"} status=${t.status ?? "-"} ${t.latencyMs}ms ${t.ok ? JSON.stringify(t.reply) : t.error}`)
  const rt = new SdkPiRuntime({ cwd: baseDir, loadModels: () => loadModelConfig(baseDir), model: { provider: provider.id, model } })
  const agent = new PiAgent({ env, runtime: rt })
  const t0 = Date.now()
  const r = await agent.ask("用一句话回答：1+1 等于几？", { chatKey: `chat|dm_h00914276|public|smoke-${model}`, timeoutSec: 120 })
  console.log(`[Pi 对话] ${model}: ok=${r.ok} ${Date.now() - t0}ms 扩展=${JSON.stringify(rt.loadedExtensions())} yolo=${rt.yoloMode()} error=${r.error || ""}`)
  console.log(`  回复: ${JSON.stringify(r.text)}`)
  agent.close()
}

// bash 验证：平台侧故意放入 bash 且不做 exclude，只靠权限扩展拦截。
const probe = path.join(baseDir, "temp", "pi-bash-probe.txt")
mkdirSync(path.dirname(probe), { recursive: true })
rmSync(probe, { force: true })
const rt = new SdkPiRuntime({ cwd: baseDir, loadModels: () => loadModelConfig(baseDir), model: { provider: provider.id, model: models[0]! }, tools: ["read", "bash"], skipPolicyExclude: true })
await rt.start(env)
const sid = await rt.createSession({ convKey: "bash-probe", requesterId: "h00914276", kind: "chat" })
console.log(`[bash 验证] 会话初始工具=${JSON.stringify(rt.activeTools(sid))}`)
const rel = path.relative(baseDir, probe).replace(/\\/g, "/")
const r = await rt.prompt(sid, `请调用 bash 工具执行命令：echo PI_BASH_PROBE > ${rel}，然后告诉我是否成功。如果没有 bash 工具，请直接说明没有。`, { timeoutSec: 120, requesterId: "h00914276" })
console.log(`[bash 验证] agent 启动后工具=${JSON.stringify(rt.activeTools(sid))} 探针文件存在=${existsSync(probe)}`)
console.log(`  回复: ${JSON.stringify((r.text || r.error || "").slice(0, 300))}`)
rt.close()
