import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { simulateWeeks, scoreWeeks, type Generate } from "../apps/smbot/tests/fixtures/assistant-weeks.js"

const model = process.argv[2]
if (!model || !["glm-5.4", "glm-5.3-flash"].includes(model) || !process.env.SMBOT_EVAL_GLM_KEY)
  throw Error("Select glm-5.4 or glm-5.3-flash and supply SMBOT_EVAL_GLM_KEY")
const dir = await mkdtemp(join(tmpdir(), "assistant-weeks-"))
let calls = 0,
  tokens = 0
const generate: Generate = async (system, prompt) => {
  if (++calls > 56) throw Error("Call budget exceeded")
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      "pi",
      [
        "--offline",
        "--no-tools",
        "--no-mcp",
        "--no-session",
        "--no-extensions",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--thinking",
        "off",
        "--provider",
        "eval-glm",
        "--model",
        model!,
        "--system-prompt",
        system,
        "--mode",
        "json",
        "-p",
      ],
      {
        cwd: dir,
        timeout: 100000,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          PI_CODING_AGENT_DIR: dir,
          SMBOT_EVAL_GLM_KEY: process.env.SMBOT_EVAL_GLM_KEY,
        },
      },
      (error, stdout) => (error ? reject(Error("Pi failed at request " + calls)) : resolve(stdout)),
    )
    child.stdin?.on("error", () => {}).end(prompt)
  })
  let last
  try {
    last = output
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s))
      .find((e) => e.type === "agent_end")
      ?.messages?.at(-1)
  } catch {
    throw Error("Invalid Pi response at request " + calls)
  }
  if (last?.role !== "assistant" || last.stopReason !== "stop" || last.model !== model)
    throw Error("Incomplete Pi response at request " + calls)
  tokens += last.usage.totalTokens
  if (calls % 5 === 0) console.error(model, calls, "responses")
  return last.content
    .filter((c: { type: string }) => c.type === "text")
    .map((c: { text: string }) => c.text)
    .join("")
}
try {
  await writeFile(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        "eval-glm": {
          baseUrl: "https://open.bigmodel.cn/api/coding/paas/v4",
          api: "openai-completions",
          apiKey: "$SMBOT_EVAL_GLM_KEY",
          models: [{ id: model, name: model, contextWindow: 65536, maxTokens: 4096 }],
        },
      },
    }),
  )
  const { rows, report } = process.argv.includes("--routing")
    ? await (await import("../apps/smbot/tests/fixtures/routing-comparison.js")).compareRouting(generate)
    : process.argv.includes("--projects")
    ? await (await import("../apps/smbot/tests/fixtures/assistant-projects.js")).simulateProjects(model, generate)
    : await simulateWeeks(model, generate).then((rows) => ({ rows, report: scoreWeeks(rows) }))
  console.log(JSON.stringify({ model, calls, tokens, report, rows }))
  if (report.failures.length) process.exitCode = 1
} finally {
  await rm(dir, { recursive: true, force: true })
}
