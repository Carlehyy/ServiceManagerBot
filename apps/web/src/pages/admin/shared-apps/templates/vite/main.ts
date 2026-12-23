import './style.css'

type Ticket = {
  title: string
  level: 'P1' | 'P2' | 'P3'
  status: '待受理' | '处理中' | '已解决'
  channel: '门户' | '电话' | '邮件'
}

// 只使用合成数据。替换为自己的业务时可从这里开始。
const tickets: Ticket[] = [
  { title: '跨站点同步延迟', level: 'P1', status: '处理中', channel: '电话' },
  { title: '新增协作成员', level: 'P3', status: '待受理', channel: '门户' },
  { title: '报表导出失败', level: 'P2', status: '已解决', channel: '门户' },
  { title: '更新值班表', level: 'P3', status: '已解决', channel: '邮件' },
  { title: '文件预览异常', level: 'P2', status: '处理中', channel: '门户' },
  { title: '服务访问中断', level: 'P1', status: '已解决', channel: '电话' },
  { title: '导入历史清单', level: 'P3', status: '待受理', channel: '门户' },
  { title: '订阅日报', level: 'P3', status: '已解决', channel: '门户' },
]

const level = document.querySelector<HTMLSelectElement>('#level')!
const statusFilter = document.querySelector<HTMLSelectElement>('#status')!
const list = document.querySelector('#tickets')!
const chart = document.querySelector('#chart')!

function text(value: string) {
  const element = document.createElement('span')
  element.textContent = value
  return element
}

function render() {
  const rows = tickets.filter(ticket =>
    (!level.value || ticket.level === level.value) &&
    (!statusFilter.value || ticket.status === statusFilter.value)
  )
  const solved = rows.filter(ticket => ticket.status === '已解决').length
  document.querySelector('#total')!.textContent = String(rows.length)
  document.querySelector('#resolved')!.textContent = '已解决 ' + solved + ' 件，未解决 ' + (rows.length - solved) + ' 件'

  chart.replaceChildren()
  for (const channel of ['门户', '电话', '邮件']) {
    const count = rows.filter(ticket => ticket.channel === channel).length
    const bar = document.createElement('progress')
    bar.setAttribute('aria-label', channel)
    bar.max = rows.length || 1
    bar.value = count
    chart.append(text(channel), bar, text(String(count)))
  }

  list.replaceChildren()
  if (rows.length === 0) list.textContent = '没有符合条件的工单，请调整筛选条件。'
  for (const ticket of rows) {
    const row = document.createElement('div')
    row.className = 'ticket'
    row.append(text(ticket.level), text(ticket.title), text(ticket.channel), text(ticket.status))
    list.append(row)
  }
}

level.addEventListener('change', render)
statusFilter.addEventListener('change', render)
document.querySelector('#reset')!.addEventListener('click', () => {
  level.value = ''
  statusFilter.value = ''
  render()
})
render()

window.addEventListener('message', event => {
  if (event.source !== parent || event.data?.type !== 'smbot:theme') return
  document.documentElement.dataset.theme = event.data.theme === 'dark' ? 'dark' : 'light'
})
if (parent !== window) parent.postMessage({ type: 'smbot:ready' }, '*')
