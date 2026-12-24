// Only the current message can supply literals. Skill instructions, model
// completions, history and tool results never participate in this extraction.
const quoted = /「([^」]*)」|“([^”]*)”|『([^』]*)』|"([^"]*)"|《([^》]*)》/gu
const note = /笔记(?!本)|\bnotes?\b/iu
const save =
  /(?:保存|存入|存到|存进|记到|记入|写入|新建|创建|新增|改成|改为|修改|更新)(?!(?:过|好)?的)|\b(?:save|create|update)\b/iu
const lookup =
  /查|读|打开|找|看|调取|原文|整理|总结|内容|写了什么|有什么|有哪些|记了什么|写的什么|帮我翻|帮我搜|检索|搜索|列出|调出|回顾|\b(?:read|show|find|get)\b/iu
const draft =
  /(?:不要|不必|不用|别|禁止|暂不|无需|先不|不允许).{0,8}(?:存|写|记入|修改|更新|创建|新建)|只(?:要|需)?(?:看|读|起草|草拟|预览)|仅(?:供)?(?:查看|预览)|草稿|\b(?:draft|do not save)\b/iu
const mixed =
  /(?:列出|查询|查找|读取|新建|创建|分派|更新|根据|从)(?:我的|本人|所有|这个|已有)?(?:项目|任务)|委派|小鲁班发送/u
const ambiguous =
  /如果|假如|示例|举例|如何|怎么|能否|是否|另一名|其他人|他人|别人|分别|多条|两条|润色|改写|翻译|扩写|总结|整理成|并且|再把|[?？]/u
const titleField = /(?:标题|题目|题名|命名|题)\s*(?:就用|叫做|叫|是|为|用|设为|取名)?\s*[：:]?\s*\x00(\d+)\x00/u
const bodyField = /(?:正文|内容)\s*(?:只写|写成|为|是|写)?\s*[：:]?\s*\x00(\d+)\x00/u
const quotedObject = /(?:把|将)\s*\x00(\d+)\x00\s*(?:原样|原封不动|一字不改)?\s*(?:保存|存到|存入|存进|记到|记入|写入)/u

function literal(request: string, values: string[]) {
  if (ambiguous.test(request) || values.length > 2 || !values.length) return
  const field = (pattern: RegExp) => {
    const index = request.match(pattern)?.[1]
    return index === undefined ? undefined : values[Number(index)]
  }
  const title = field(titleField)
  const text =
    values.length === 2
      ? (field(bodyField) ?? field(quotedObject))
      : request.match(/(?:把|将)\s*([^，。！？,;；\n\x00]+?)\s*原样(?:保存|存进|存到|存入)/u)?.[1]
  if (title?.trim() && text?.trim()) return { title: title.trim(), text }
}

export function noteRequest(text: string) {
  // Mask quoted content before interpreting commands, including negations.
  if (text.includes("\u0000")) return
  const values: string[] = []
  const request = text.replace(quoted, (_, ...groups: string[]) => {
    const value = groups.slice(0, 5).find((v) => v !== undefined)!
    return "\u0000" + (values.push(value) - 1) + "\u0000"
  })
  if (!note.test(request) || mixed.test(request)) return
  const write = save.test(request) && !draft.test(request)
  if (!write && !lookup.test(request) && !draft.test(request)) return
  return { write, literal: write ? literal(request, values) : undefined }
}

export const noteInstructions =
  "本轮只使用本人的笔记工具。不得用项目、任务、记忆或对话记录代替笔记查询。工具不可用时明确说明。" +
  "用户已给出标题和正文并明确要求保存（包括先核对）时，必须调用保存工具生成系统预览。" +
  "保留原文的标点、换行和空格。不得声称已写入，不要要求回复确认，只有系统确认按钮才能提交。" +
  "仅请求草稿时不调用保存。标题或内容不清楚时先询问。"
