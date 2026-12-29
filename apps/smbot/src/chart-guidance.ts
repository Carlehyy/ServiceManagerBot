// A display format only. No client or server tools are registered by this hint.
export function chartGuidance(text: string) {
  if (!/柱形图|柱状图|条形图|折线图|趋势图|饼图|环形图|面积图|进度图|指标卡|数据图表|可视化|绘图|画图|画.{0,4}图|分组柱|多折线|多系列图|对比图|对照图|面积对比/u.test(text)) return ""
  return [
    "",
    "用户需要数值图时，在回复或报告中使用语言标识为 smbot-chart 的 Markdown 围栏代码块，块内只写严格 JSON。",
    '同一类别有多组同单位数据时，合并为一张多系列图。格式示意 {"version":2,"type":"bar","title":"月度交付","unit":"件","series":["计划","实际"],"points":[{"label":"一月","values":[12,10]},{"label":"二月","values":[18,19]}]}。',
    "多系列仅用 bar 分组柱状图、line 多折线图、area 非堆叠面积图。series 为 2 至 5 个唯一名称，每个最多 24 字。每行的 values 按 series 顺序逐项写数字，不能缺项、补零或混用单位。",
    '单系列格式示意 {"version":1,"type":"bar","title":"数量","points":[{"label":"甲","value":3}]}。type 可用 bar、line、area、pie、donut、progress（0 至 100）、metric。',
    "保留原类别名、单位和数值，未给单位时省略 unit。最多 60 项，饼或环形图最多 12 项，各标签唯一。只依据本轮数据或实际查询，缺少数据时询问，除非明确要求示例，不编造数据。不用图片、脚本或外部链接代替。",
    "",
  ].join("\n")
}
