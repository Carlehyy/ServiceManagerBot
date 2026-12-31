export const oneLine =
  /(?:只|仅)(?:允许|需要|能|需|可)?(?:回复|返回|输出|回答|给出|回传)[^，,。；;行\n]{0,14}(?<![第\d十])(?:一|1)行/
export const secondLink = /第[二2]行[^，,。；;\n]{0,30}(?:链接|下载|link)/i

export function draftReferences(question: string) {
  const q = question.normalize("NFKC")
  if (
    !/交稿|稿件|文稿|草稿|成稿/.test(q) ||
    !/版次|版本|哪一?版|几版/.test(q) ||
    /(?:不必|无需|不用|不要|不需要|(?<!分)别|禁止)(?:再)?(?:提供|回答|说明|写|列|说|给出|包含|显示)?(?:具体)?(?:版次|版本|几版|哪一?版)|历史版本|截至|当时|昨天|上周|昨日|上个月|对比|差异|改写|请修改|帮我写|重新生成|发送给|下载|路由规则/.test(
      q,
    )
  )
    return
  const refs = [...new Set([...q.matchAll(/#\s*(\d{1,12})(?!\d)/g)].map((m) => m[1]!))]
  if (!refs.length || refs.length > 8) return
  return refs
}
