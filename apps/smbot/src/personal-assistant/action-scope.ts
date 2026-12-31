// Only the member's own words can grant an action. A quoted ticket, a tool
// result and an earlier assistant suggestion are never a grant.
export function commandText(text: string, mask: (quote: string, offset: number) => string = () => "◇") {
  return text.replace(/「[^」]*」|“[^”]*”|"[^"]*"|『[^』]*』|《[^》]*》|‘[^’]*’|\x60[^\x60]*\x60/gu, mask)
}

type Scope = "normal" | "none" | "read" | "update_task_progress" | "create_project" | "create_task"

const stop = /(?:撤回|撤销|取消|作废)(?:刚才|上一|前面|之前|本次|这次|那|这|操作|请求|计划|变更|执行|预览|创建|新增|更新)|(?:要求|指令|操作|计划|预览|请求)(?:取消|作废|撤回|撤销)|^(?:不要|不用|别做|算了|停下|先停|取消|撤回|撤销|作废|先放一放|先别动)[吧了下]*$/u
const noTools = /(?:不(?:要|用|必|得|能|需要|允许)?|别|禁止|请勿|切勿|严禁|不许|无需)(?:再|去|使用|用|调用|借助|访问|连接|运行|执行|通过|任何|外部|系统|第三方|的)*(?:工具|插件|脚本|接口|API|MCP)|只(?:用|根据|依据)(?:我给的|以上|下列|下文|原文|本条|这段)/iu
const action = /创建|新增|新建|建立|添加|修改|改动|变更|更新|调整|删除|移除|分派|指派|改派|派给|委派|委托|让.{0,8}助手|交给|转交|转发|发给|发出|发送|发消息|发到|外发|通知|回复客户|写入|保存|记入|记下|记录到|登记|录入|提交|执行|操作|调用|运行|建单|派单|标为|标记|结单|关单|关闭|完结|跟进事项|提醒我|待办/u
const restricted = /(?:没(?:有)?(?:让|要|叫|要求|同意|授权)|不是(?:要|让|叫|请)|不要|不用|不必|不需要|禁止|不许|不得|不准|不允许|无需|先别|别再|请勿|暂缓|暂不|先不|切勿|严禁|不能|勿|别)(?!忘|漏|担心|错过|人|的|处|名)/u
const direct = /不(?:再|用|予|做|去|要|对外|直接|实际|自动|允许|继续)*(?:建(?!议)|创建|新建|新增|添加|写|改|动|删|更新|保存|提交|执行|操作|调用|运行|发(?!生|现|票)|外发|通知|转发|指派|分派|派单|委派|委托|交给|留档|记入|登记|派给|调整|标为|标记|结单|关单|关闭|完结|同步到)/u
const previewOnly = /(?:只|仅)(?:需|要|做|供|限)?(?:查|读|看|拟|起草|草拟|整理|分析|预览|列出|提供建议|给建议|改文案|修改文案|改措辞|写草稿)|仅供(?:内部|参考)|未经.{0,10}(?:确认|同意|批准)|确认前|批准前/u

// Normalize only the adverb at a request or device boundary. In “这部分别删除”
// the same two characters cross a word boundary and 别 is still a prohibition.
function forNegation(clause: string) {
  return clause.replace(/(^|电脑上?|主机上?|设备上?|◇上?)(请你?|请?帮我)?(先|再|然后)?分别/gu, "$1$2$3逐一")
}

function forbidden(clause: string) {
  clause = forNegation(clause)
  if (direct.test(clause)) return true
  const marker = restricted.exec(clause)
  if (!marker) return false
  const tail = clause.slice(marker.index + marker[0].length)
  return action.test(tail) || /发(?:了|出去|给|群|邮件)?$/u.test(tail) || /^(?:再|给我|去|直接|对外|实际|自动)*(?:建|写|改|动|删|发|转|存|做|派|记|建单)/u.test(tail)
}

const separators = /[，,。；;！!？?\n]/u

// A service named only to forbid it must not trigger a plugin lookup.
export function requestedClauses(subject: string) {
  return subject.split(separators).filter(c => !forbidden(c.replace(/\s/gu, ""))).join("，")
}

// Only allow a single, independently requested project operation alongside a
// prohibition. A generic write grant would also enable unrelated providers.
function projectAction(clause: string) {
  if (/(?:进度.{0,6}(?:改为|调到|改到|更新|修改|调整|设为)|(?:更新|修改|调整).{0,16}进度)/u.test(clause)) return "update_task_progress"
  const target = clause.match(/(?:创建|新建|新增|建立|添加|补充|建)(?:一个|一条|一项|个|空|新的|◇)*(项目|任务)/u)?.[1]
  return target === "项目" ? "create_project" : target === "任务" ? "create_task" : undefined
}

export function actionScope(subject: string): Scope {
  const text = subject.replace(/\s+/gu, m => m.includes("\n") ? "。" : "")
  const clauses = text.split(separators)
  if (clauses.some(c => noTools.test(forNegation(c)))) return "none"
  if (clauses.some(c => stop.test(c) || c.endsWith("作废"))) return "read"
  const denied = clauses.filter(forbidden)
  if (!denied.length) {
    const quotation = /◇/u.test(text) && !action.test(text) && /原话|客户说|对方说|示例|引用|转述|^◇[。！!]?$/u.test(text)
    return previewOnly.test(text) || quotation ? "read" : "normal"
  }
  if (previewOnly.test(text) || /示例|假如|如果|如何|怎么|能否|是否|草稿|起草|[？?]/u.test(text)) return "read"
  const allowed = clauses.filter(c => !forbidden(c)).map(projectAction).filter(a => a !== undefined)
  const only = allowed[0]
  if (!only || allowed.length !== 1) return "read"
  // A second mention of the same operation is a conflict, not permission.
  for (const clause of denied) {
    if (/写入|执行|操作|提交|变更|数据库|落库/u.test(clause)) return "read"
    if (only === "update_task_progress") {
      if (/改|更新|调整|进度/u.test(clause)) return "read"
    } else if (/建|创|添加|新增|补充/u.test(clause)) {
      const other = only === "create_task" ? "项目" : "任务"
      if (clause.match(/项目|任务/gu)?.join("") !== other) return "read"
    }
  }
  return only
}

export function turnScope(text: string, history: readonly { role: string; text: string }[]): Scope {
  const subject = commandText(text)
  const scope = actionScope(subject)
  if (scope !== "normal") return scope
  // Follow-ups may refine text, but cannot revive revoked authority. A new
  // explicit operation in the current request starts with its own scope.
  const freshRequest = (value: string) =>
    !/按(?:原来|上|刚才|之前|刚刚)|照(?:做|旧|刚才)|继续|确认执行|改写|措辞/u.test(value) &&
    action.test(value.replace(/执行|操作|变更|待办|跟进事项/gu, ""))
  if (freshRequest(subject)) return scope
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!
    if (message.role !== "user") continue
    const earlier = commandText(message.text)
    const prior = actionScope(earlier)
    if (prior !== "normal") return prior === "none" && !/查|读取|打开/u.test(subject) ? "none" : "read"
    if (freshRequest(earlier)) break
  }
  return scope
}
