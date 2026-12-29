/** The model and the read-only shortcuts use the same user-supplied search terms. */
export function eventQuery(question: string) {
  if (
    !/事件中枢|事件通道|路由规则|工作事项|待决策|助手.{0,12}(?:跟进|经办|处理|分派)|(?:派给|交给).{0,16}助手|等我决定|需要我(?:处理|决定|拍板)|关联(?:任务|项目)|issues?\b|#\d+|交给你的事/iu.test(
      question,
    )
  )
    return
  if (
    !/进度|进展|情况|怎样|怎么样|如何|哪些|谁|查询|查[看一]|查下|待决策|等我决定|需要我|签收|完成|结果|成果|依据|原因|为什么|办得|怎么了|多少|状态|在忙|跟进|处理[了中]|分派|派给|规则|通道/u.test(
      question,
    )
  )
    return
  if (/事件通道|路由规则|事件中枢.{0,10}(?:规则|配置|设置|策略)/u.test(question)) return { settings: true, terms: [] }
  const numbers = [...new Set(question.match(/#\d{1,16}(?!\d)/g))].slice(0, 8)
  return {
    settings: false,
    terms: numbers.length ? numbers : [question.match(/[「“《]([^」”》]{1,100})[」”》]/u)?.[1] ?? ""],
  }
}
