/** 「收件人：」约定解析（纯函数）：合并去重、工号校验、上限截断、正文保留与清理。 */
import { describe, expect, it } from "vitest"
import { MAX_RECIPIENTS, MISSING_RECIPIENT_LINE_WARNING, formatRecipients, parseInstructionRecipients } from "../src/features/schedule-recipients.js"

describe("parseInstructionRecipients", () => {
  it("没有收件人行：正文原样保留（仅裁剪首尾空白），不收件人", () => {
    const r = parseInstructionRecipients("\n  汇总今天待我检视的 MR  \n第二行\n")
    expect(r.recipients).toEqual([])
    expect(r.cleanedInstruction).toBe("汇总今天待我检视的 MR  \n第二行")
    expect(r.errors).toEqual([])
    expect(r.warnings).toEqual([])
  })

  it("单个收件人行：支持中英文逗号/顿号/分号/空白分隔", () => {
    const r = parseInstructionRecipients("查准入单\n收件人：h00914276，z00100001、h12345678;z00100002 z00100003")
    expect(r.errors).toEqual([])
    expect(r.recipients).toEqual(["h00914276", "z00100001", "h12345678", "z00100002", "z00100003"])
    expect(r.cleanedInstruction).toBe("查准入单")
  })

  it("多行收件人合并去重并给出去重提示（保持首次出现顺序）", () => {
    const r = parseInstructionRecipients("正文\n收件人：h00914276,z00100001\n收件人:h12345678,h00914276")
    expect(r.recipients).toEqual(["h00914276", "z00100001", "h12345678"])
    expect(r.warnings).toContain("收件人「h00914276」重复，已去重")
    expect(r.errors).toEqual([])
  })

  it("非工号（群号）进 errors 且不进入收件人名单", () => {
    const r = parseInstructionRecipients("正文\n收件人：h00914276,1022664912033419453")
    expect(r.recipients).toEqual(["h00914276"])
    expect(r.errors.some((e) => e.includes("1022664912033419453") && e.includes("不是有效工号"))).toBe(true)
  })

  it("收件人行没写工号：报错提示删除整行", () => {
    const r = parseInstructionRecipients("正文\n收件人：")
    expect(r.recipients).toEqual([])
    expect(r.errors).toEqual(["收件人行未填写工号（如需只执行不通知，请删除整行）"])
    expect(r.cleanedInstruction).toBe("正文")
  })

  it("只有收件人行、没有正文：报正文为空", () => {
    const r = parseInstructionRecipients("收件人：h00914276")
    expect(r.recipients).toEqual(["h00914276"])
    expect(r.cleanedInstruction).toBe("")
    expect(r.errors).toContain("任务内容为空：去掉收件人行后没有可执行的正文")
  })

  it("超过 50 个：按出现顺序截断并提示丢弃数量", () => {
    const ids = Array.from({ length: MAX_RECIPIENTS + 5 }, (_, i) => `a${String(i + 1).padStart(8, "0")}`)
    const r = parseInstructionRecipients(`正文\n收件人：${ids.join(",")}`)
    expect(r.recipients).toHaveLength(MAX_RECIPIENTS)
    expect(r.recipients[0]).toBe("a00000001")
    expect(r.recipients.at(-1)).toBe(`a${String(MAX_RECIPIENTS).padStart(8, "0")}`)
    expect(r.warnings).toContain(`收件人超过 ${MAX_RECIPIENTS} 个，已截断为前 ${MAX_RECIPIENTS} 个（丢弃 5 个）`)
    expect(r.errors).toEqual([])
  })

  it("「收件人：」出现在句子中间不算收件人行（必须独占一行），但给出非阻断提示", () => {
    const r = parseInstructionRecipients("请把结果发给收件人：h00914276 并抄送 z00100001")
    expect(r.recipients).toEqual([])
    expect(r.cleanedInstruction).toBe("请把结果发给收件人：h00914276 并抄送 z00100001")
    expect(r.warnings).toEqual([MISSING_RECIPIENT_LINE_WARNING])
    expect(r.errors).toEqual([])
  })

  it("收件人行容忍缩进与 Markdown 列表符（-、*、•），列表符不属于正文", () => {
    const r = parseInstructionRecipients("正文\n  - 收件人：h00914276\n\t* 收件人:h12345678\n  • 收件人：z00100001")
    expect(r.recipients).toEqual(["h00914276", "h12345678", "z00100001"])
    expect(r.cleanedInstruction).toBe("正文")
    expect(r.warnings).toEqual([])
    expect(r.errors).toEqual([])
  })

  it("正文提到「收件人」但没写成收件人行：不误匹配，只提示（不阻断）", () => {
    const r = parseInstructionRecipients("把汇总发给收件人：h00914276")
    expect(r.recipients).toEqual([])
    expect(r.warnings).toContain(MISSING_RECIPIENT_LINE_WARNING)
    expect(r.errors).toEqual([])
    expect(r.cleanedInstruction).toBe("把汇总发给收件人：h00914276")
  })

  it("formatRecipients 输出稳定展示串", () => {
    expect(formatRecipients(["h00914276", "z00100001"])).toBe("h00914276、z00100001")
    expect(formatRecipients([])).toBe("")
  })
})
