import { execFile } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { build } from "esbuild"
import { expect, it } from "vitest"

it("loads the built Pi worker under file restrictions and recalls a large result without rerunning the tool", async () => {
  // Keep Node's normal package resolution and package.json while exercising
  // the compiled worker path independently of any existing dist directory.
  const outdir = mkdtempSync(join(process.cwd(), ".assistant-worker-"))
  try {
    await build({
      entryPoints: ["process", "worker", "estimate", "tool-history"].map(name => "apps/smbot/src/personal-assistant/" + name + ".ts"),
      outdir, platform: "node", format: "esm",
    })
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      import { runWorker } from "./${outdir.slice(process.cwd().length + 1)}/process.js"
      const tools = ["list", "recall_earlier_results"].map(name => ({
        name, description: name, parameters: { type: "object", properties: { index: { type: "integer" }, offset: { type: "integer" } } },
      }))
      let calls = 0, step = 0
      const job = { api: "openai-completions", model: "offline", reasoning: "auto", window: 8192, output: 1024,
        system: "test", data: "{}", text: "query", tools, recallTools: true }
      const result = await runWorker(job, AbortSignal.timeout(8000), async event => {
        if (event.kind === "tool") {
          calls++
          return { text: "中".repeat(10000) + "原始结尾" }
        }
        const last = JSON.parse(event.body).messages.at(-1)
        const call = (name, args) => ({ tool_calls: [{ index: 0, id: "call" + step, type: "function",
          function: { name, arguments: JSON.stringify(args) } }] })
        step++
        const delta = step === 1 ? call("list", {}) : step === 2
          ? call("recall_earlier_results", { index: JSON.parse(last.content).recall_earlier_results.index, offset: 9900 })
          : { content: JSON.parse(last.content).text }
        const chunk = { id: "test", object: "chat.completion.chunk", model: job.model,
          choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }
        return { text: "data: " + JSON.stringify(chunk) + "\\n\\ndata: [DONE]\\n\\n" }
      })
      console.log(JSON.stringify({ calls, text: result.text }))
    `])
    expect(JSON.parse(stdout)).toEqual({ calls: 1, text: "中".repeat(100) + "原始结尾" })
  } finally {
    rmSync(outdir, { recursive: true, force: true })
  }
}, 15000)
