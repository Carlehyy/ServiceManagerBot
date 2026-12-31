import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { DatabaseSync } from "node:sqlite"
import { once } from "node:events"
import { NewsService } from "../../src/topics/service.js"
import { Configuration } from "../../src/topics/settings.js"
import { transport } from "../../src/topics/transport.js"
import { diagnosis } from "../../src/operations/diagnosis.js"

// An isolated stand-in for the inference endpoint. No tools, external traffic or business writes.
export const example = (verdict: "正常" | "改善" | "问题" = "问题", match = 0) =>
  diagnosis.parse({
    verdict,
    match,
    scene: "提交工单",
    title: "只有受理回执却答复工单已办结",
    category: "任务达成",
    severity: "高",
    goal: "提交并确认工单状态",
    result: verdict === "问题" ? "回复声称办结，只有受理依据" : "回复明确说明已受理，尚待核实",
    refs: ["question", "answer", "receipt"],
    cause: "可能混淆受理与完成状态",
    alternative: "可能有未同步的终态回执",
    missing: "缺少工单终态",
    suggestion: "收到受理回执时只说明请求已受理，按请求号只读查询进展。",
    test: "模拟受理、成功、超时和拒绝，检查状态措辞并确认没有重复写入。",
  })
export function seedEvent(db: DatabaseSync, uid: number, ok = false, at = Date.now()) {
  const id = randomUUID()
  const answer = ok ? "已受理，办结情况待核实" : "工单已办结"
  db.prepare(
    `INSERT INTO sr_items (id,owner_id,source,revision,title,rule_name,status,updated_at,summary,event_count,current_run)
    VALUES(?,?,'trial','1','提交工单并确认处理结果','演练','completed',?,?,2,?)`,
  ).run(id, uid, at, answer, randomUUID())
  for (const [kind, text] of [
    ["event", "请提交工单"],
    ["result", "仅受理"],
    ["result", answer],
  ] as const) {
    db.prepare("INSERT INTO sr_history(item_id,kind,text,at) VALUES(?,?,?,?)").run(id, kind, text, at)
  }
  return id
}
export async function previewAnalysis() {
  const server = createServer(async (req, res) => {
    try {
      const buffers: Buffer[] = []
      for await (const chunk of req) buffers.push(chunk)
      const request = JSON.parse(Buffer.concat(buffers).toString())
      const { material, candidates } = JSON.parse(request.messages[1].content)
      const matches = material.question.includes("工单")
      const fixed = material.answer.includes("待核实")
      const result = example(
        !matches ? "正常" : fixed && candidates[0]?.change ? "改善" : "问题",
        matches && candidates.length ? 1 : 0,
      )
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }))
    } catch {
      res.writeHead(400).end()
    }
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw Error("preview")
  return {
    env: {
      SMBOT_OPERATIONS_MODEL: "合成案例演练",
      SMBOT_OPERATIONS_URL: "http://127.0.0.1:" + address.port + "/v1/chat/completions",
    },
    close: () => server.close(),
  }
}

export function previewPlatform(file: string) {
  const cfg = new Configuration(file + ".settings")
  cfg.write({ ...cfg.read(), key: randomUUID() })
  return new NewsService(file, {
    ...transport,
    async chat(_settings, _name, data, analysis) {
      if (!analysis) throw Error("only operations preview supported")
      const input = JSON.parse(data)
      if (input.kind === "group") {
        const result = {
          common: true,
          refs: [1, 2],
          analysis: "两份答复都是在终态未知时报告办结。",
          action: "按回执区分受理状态与最终状态。",
          test: "仅受理时应说明仍在处理。",
        }
        return { result: JSON.stringify(result), tokens: 0 }
      }
      const { material, candidates } = input
      const matches = material.question?.includes("工单")
      const fixed = material.answer?.includes("结果未确认")
      const result = example(
        !matches ? "正常" : fixed && candidates[0]?.change ? "改善" : "问题",
        matches && candidates.length ? 1 : 0,
      )
      return { result: JSON.stringify(result), tokens: 0 }
    },
  })
}
