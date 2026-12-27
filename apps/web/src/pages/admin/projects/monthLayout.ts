// ReUI 的跨日任务按周排成连续的条带。整月共用显示上限，但只为每周实际占用的行分配高度。
export function monthLayout(lanes: number[], height: number, narrow: boolean) {
  // 单位 rem。每条 1.75，日期、上下留白及边框共 2.25。窄格的更多入口独占一行。
  const minimumsFor = (limit: number) =>
    lanes.map((count) => {
      const rows = Math.max(1, Math.min(count, limit))
      return 2.25 + rows * 1.75 + (narrow && count > limit ? 1.5 : 0)
    })

  // 至少保留一条，极矮窗口由月历内部滚动。限高避免单周独占整屏。
  let limit = 1
  let minimums = minimumsFor(limit)
  while (limit < Math.min(8, Math.max(...lanes))) {
    const next = minimumsFor(limit + 1)
    if (next.reduce((sum, value) => sum + value, 0) > height) break
    minimums = next
    limit++
  }
  return { limit, minimums }
}
