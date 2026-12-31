// Opt-in only. Run after npm run build. No production configuration or incoming messages.
import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, appendFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { createSmartRoutingRuntime } from "../dist/smbot/smart-routing/runtime.js"
import { SmartRoutingStore } from "../dist/smbot/smart-routing/store.js"
import { ModelStorage } from "../dist/smbot/model-config/storage.js"
import { personalLead } from "../dist/smbot/personal-assistant/routing.js"
import { runtimeDataPath } from "../dist/smbot/paths.js"
import { documentSchema } from "../dist/smbot/model-config/contract.js"

const [model, levels, ids, file, repeat = "1"] = process.argv.slice(2)
if (!["MiniMax-M4", "glm-5.4", "glm-5.3-flash"].includes(model)) throw Error("Specify one supported model")
const mini = model === "MiniMax-M4"
const endpoint = mini ? "https://api.minimaxi.com/v1" : "https://open.bigmodel.cn/api/coding/paas/v4"
const key = mini ? process.env.MINIMAX_KEY : process.env.GLM_KEY
delete process.env.MINIMAX_KEY
delete process.env.GLM_KEY
if (!key || !file || existsSync(file) || existsSync(file + ".blind") || !/^[1-9]$/.test(repeat))
  throw Error("Provide credentials and an unused report path")
const cases = readFileSync(new URL("../apps/smbot/tests/fixtures/event-decisions.tsv", import.meta.url), "utf8")
  .trim()
  .split(/\r?\n/)
  .slice(1)
  .map((line) => line.split("\t"))
const samples = ids === "all" ? cases : ids.split(",").map((id) => cases.find((row) => row[0] === id))
const efforts = levels.split(",")
if (
  samples.some((row) => !row) ||
  efforts.some((level) => !["auto", "high", "low", ...(mini ? ["medium"] : [])].includes(level))
)
  throw Error("Unknown case or unsupported reasoning")
const write = (path, obj) => appendFileSync(path, JSON.stringify(obj) + "\n", { mode: 0o600 })
async function run([id, expected, required, forbidden, title, body], reasoning) {
  const dir = mkdtempSync(join(tmpdir(), "event-eval-"))
  const store = new SmartRoutingStore(null)
  let runtime
  try {
    const config = documentSchema.parse({
      version: 1,
      revision: 1,
      providers: [
        {
          id: randomUUID(),
          name: "合成评测",
          kind: "chat",
          enabled: true,
          protocol: "openai",
          endpoint,
          apiKey: "",
          engineId: "",
          models: [{ slot: "chat", name: model, reasoning, preferred: true }],
        },
      ],
    })
    new ModelStorage(runtimeDataPath(dir, "modelConfig", "isolated")).write(1, config)
    const sent = []
    const transport = async (_, init) => {
      const request = JSON.parse(init.body)
      if (request.model !== model) throw Error("Unexpected model")
      const attempt = { effort: request.reasoning_effort ?? "default", status: null }
      sent.push(attempt)
      const response = await fetch(endpoint + "/chat/completions", {
        method: "POST",
        signal: init.signal,
        redirect: "error",
        headers: { "content-type": "application/json", authorization: "Bearer " + key },
        body: init.body,
      })
      attempt.status = response.status
      return response
    }
    runtime = createSmartRoutingRuntime(store, {
      registry: {
        catalog: () => ({ status: "ready", agents: new Map() }),
        open: () => {
          throw Error("No tools")
        },
      },
      personal: personalLead(
        dir,
        { pluginIdentity: () => ({ owner: "member" }), activeCredentialStamp: () => "active" },
        transport,
      ),
    })
    store.saveEnabled(1, true, store.settings(1).revision)
    store.saveAssistant(1, {
      ...store.assistant(1),
      enabled: true,
      agentId: "@personal",
      principles:
        "已完成且无需跟进的常规通知忽略。需要本人决定时请示，保留事实、选项和限制。只做内部分析，不批准执行或外发。",
    })
    const event = {
      source: id.replace(/\d+$/, ""),
      type: id === "github01" ? "issues.opened" : "message",
      title,
      body: body.replaceAll("\\n", "\n"),
      event_id: id,
      thread_id: id,
    }
    if (id === "github01") event.summary = "仓库 northwind-demo/report-kit，维护者林澈留言（合成业务场景）"
    const receipt = runtime.ingest(1, event)
    while (!store.getRun(1, receipt.id).finishedAt) await sleep(100)
    const attempts = store.db
      .prepare(
        "SELECT elapsed,budget,input,output,reasoning,action,reason FROM sr_model_attempts ORDER BY step,ordinal",
      )
      .all()
    const status = store.getRun(1, receipt.id).status
    const card = store.listAttention(1, 1).items[0]
    const brief = card?.brief
    const text = JSON.stringify({ summary: card?.summary, ...brief, evidence: undefined })
    const missing = required.split(";").filter((group) => !group.split("|").some((word) => text.includes(word)))
    const invalid = forbidden.split("|").filter((word) => word && text.includes(word))
    const verified = !!(brief && !brief.unverified && brief.evidence.length && brief.options.length >= 2)
    const pass = expected === "ignore" ? status === "ignored" : status === "completed" && verified && !missing.length && !invalid.length
    const code = randomUUID()
    write(file + ".blind", { code, id, event, summary: card?.summary, brief })
    write(file, {
      code,
      id,
      model,
      reasoning,
      sent,
      attempts,
      status,
      pass,
      missing,
      invalid,
      verified,
      ms: attempts.reduce((t, a) => t + a.elapsed, 0),
    })
    console.log(
      id,
      reasoning,
      status,
      pass,
      sent.map((x) => x.status),
    )
    if (sent.some((s) => [401, 403, 429].includes(s.status))) throw Error("Provider unavailable, stop this batch")
  } finally {
    await runtime?.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
for (let n = 0; n < Number(repeat); n++)
  for (const row of samples) {
    for (const level of efforts) await run(row, level)
    efforts.push(efforts.shift())
  }
