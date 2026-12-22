/** 只读示例。日期相对当天，勾选状态仅存在当前 React 页面。 */
export const tasks = [
  { title: '复核支付网关限流参数', account: '云岑零售', owner: '林溪', day: 0, time: '09:30', urgent: true },
  { title: '确认主备切换演练窗口', account: '远帆物流', owner: '陈卓', day: 0, time: '11:00', urgent: true },
  { title: '整理月度服务报告', account: '晴屿文旅', owner: '余安', day: 0, time: '15:30', urgent: false },
  { title: '核对订单链路监控项', account: '云岑零售', owner: '林溪', day: 1, time: '10:00', urgent: false },
  { title: '回访工单处理结果', account: '远帆物流', owner: '陈卓', day: 2, time: '14:00', urgent: false },
  { title: '验收节前扩容方案', account: '晴屿文旅', owner: '余安', day: 4, time: '16:00', urgent: false },
]
export const goals = [
  { title: '核心链路覆盖', unit: '条', done: 38, total: 40, owner: '林溪', next: '补齐订单回调和支付对账监控' },
  { title: '故障演练', unit: '场', done: 7, total: 10, owner: '陈卓', next: '完成跨区主备切换，记录恢复用时' },
  { title: '重点客户回访', unit: '家', done: 15, total: 18, owner: '余安', next: '收集服务建议并逐一确认整改时间' },
  { title: '典型案例入库', unit: '篇', done: 21, total: 24, owner: '林溪', next: '整理接口限流、缓存穿透和重试案例' },
]
export const plans = [
  {
    name: '支付高峰保障',
    customer: '云岑零售',
    phase: 2,
    owner: '林溪',
    milestones: ['容量评估', '压测验证', '高峰值守', '复盘归档'],
  },
  {
    name: '跨区容灾演练',
    customer: '远帆物流',
    phase: 1,
    owner: '陈卓',
    milestones: ['范围确认', '预案评审', '切换演练', '结果验收'],
  },
  {
    name: '假期流量保障',
    customer: '晴屿文旅',
    phase: 0,
    owner: '余安',
    milestones: ['需求确认', '资源扩容', '巡检值守', '服务回访'],
  },
]
export const volume = [22, 30, 25, 34, 39, 44, 35, 41, 36, 27, 42, 49, 39, 51]
export const closed = [20, 29, 24, 34, 36, 42, 35, 39, 36, 25, 41, 46, 37, 50]
export function dateAt(day: number) {
  const date = new Date()
  date.setDate(date.getDate() + day)
  return date.getMonth() + 1 + '月' + date.getDate() + '日'
}
