/** 只读示例。日期相对当天，勾选状态仅存在当前 React 页面。 */
export const tasks = [
  { title: '复核支付网关限流参数', account: '云岑零售', owner: '林溪', day: 0, time: '09:30', urgent: true },
  { title: '确认主备切换演练窗口', account: '远帆物流', owner: '陈卓', day: 0, time: '11:00', urgent: true },
  { title: '整理月度服务报告', account: '晴屿文旅', owner: '余安', day: 0, time: '15:30', urgent: false },
  { title: '核对订单链路监控项', account: '云岑零售', owner: '林溪', day: 1, time: '10:00', urgent: false },
  { title: '回访工单处理结果', account: '远帆物流', owner: '陈卓', day: 2, time: '14:00', urgent: false },
  { title: '验收节前扩容方案', account: '晴屿文旅', owner: '余安', day: 4, time: '16:00', urgent: false },
]
export function dateAt(day: number) {
  const date = new Date()
  date.setDate(date.getDate() + day)
  return date.getMonth() + 1 + '月' + date.getDate() + '日'
}
