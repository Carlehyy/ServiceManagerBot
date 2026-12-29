// A display format only. No client or server tools are registered by this hint.
export function chartGuidance(text: string) {
  if (!/柱形图|柱状图|条形图|折线图|趋势图|饼图|环形图|面积图|进度图|指标卡|数据图表|可视化|绘图|画图|画.{0,4}图/u.test(text)) return ""
  return '\n用户需要数值图时，直接在回复中输出语言标识为 smbot-chart 的 Markdown 围栏代码块，块内只写严格 JSON。格式示意 {"version":1,"type":"bar","title":"数量","points":[{"label":"甲","value":3}]}。type 可用 bar、line、area、pie、donut、progress（0 至 100）、metric，可选 unit 字符串。保留用户给出的类别名、单位和数值，用户未给单位时省略 unit，最多60项，饼或环形图最多12项，各标签唯一。优先依据本轮数据或实际查询，缺少数据时询问，除非用户明确要求示例，不编造数据。不用图片、脚本或外部链接代替。\n'
}
