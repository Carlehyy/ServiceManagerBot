// Run only against a dedicated isolated test instance on this host. No model,
// plugin or upstream credentials are handled here. See docs/guides/personal-plugins.md.
import { randomBytes } from 'node:crypto'

const plugins = '/api/admin/integrations/plugins'
const assistant = '/api/personal-assistant'
const mode = process.argv[2]
const offline = mode === '--offline'
const commit = process.argv[3] === '--confirm-test-notes'
const port = Number(process.env.SMBOT_QA_PORT)
const origin = 'http://127.0.0.1:' + port
const title = '转测' + randomBytes(6).toString('hex')

class CheckError extends Error {}
function check(value, message) {
  if (!value) throw new CheckError(message)
}

function member(slot) {
  const username = process.env['SMBOT_QA_USER_' + slot]
  const password = process.env['SMBOT_QA_PASSWORD_' + slot]
  const marker = 'QA' + randomBytes(8).toString('hex')
  let cookie, space, installation, pending
  const fail = (reason) => '成员 ' + slot + ' ' + reason
  async function api(path, data, expected = 200) {
    const response = await fetch(origin + path, {
      method: data ? 'POST' : 'GET',
      headers: { origin, 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: data ? JSON.stringify(data) : undefined,
      signal: AbortSignal.timeout(130000),
      redirect: 'error',
    })
    check(response.status === expected, fail('接口状态异常 ' + response.status + '（' + (data?.action ?? path.split('/')[2]) + '）'))
    if (path === '/api/auth/login') {
      cookie = response.headers.getSetCookie().find(v => v.startsWith('smbot_session='))?.split(';')[0]
      check(cookie, fail('登录未建立会话'))
    }
    if (expected === 200) return response.json()
  }
  async function command(action, fields = {}) {
    space = await api(assistant, { username, action, revision: space?.revision, ...fields })
  }
  async function ask(text, tool, readOnly) {
    // No room ID: make the model retrieve the value without seeing an earlier answer.
    const prior = new Set(space.rooms.map(r => r.id))
    await command('send', { text, readOnly, model: space.model, modelRevision: space.modelRevision })
    const room = space.rooms[0]
    const answer = room?.messages.at(-1)
    check(room && !prior.has(room.id) && answer?.role === 'assistant', fail('未产生新对话'))
    if (room.pending) pending = room.id
    const prefix = 'pi' + installation.replaceAll('-', '') + '__'
    const calls = answer.calls ?? []
    // Some models first check whether the title exists. No other installation
    // or tool may participate, and the exact one-step preview is checked below.
    const preflight = tool === 'save' && calls.length === 2 && calls[0] === prefix + 'read'
    check((calls.length === 1 || preflight) && calls.at(-1) === prefix + tool,
      fail('实际调用与本人预期工具不符 ' + tool))
    return { room, answer }
  }
  return {
    username, marker,
    get id() { return installation },
    async login() {
      check(username && password, fail('缺少测试登录配置'))
      await api('/api/auth/login', { username, password })
      const list = await api(plugins)
      const active = list.items.filter(i => i.enabled)
      const item = active[0]
      check(list.username === username && active.length === 1 && item.manifest.id === 'weekly-notes' &&
        item.manifest.service === 'notes' && ['read','save'].every(t => item.selected.includes(t)),
        fail('请仅启用示例笔记周报，并允许读写'))
      installation = item.id
      await command('open')
      const model = space.models.find(m => m.id === space.model)
      check(model && offline === model.label.startsWith('offline.invalid · '), fail('测试模式与模型不匹配'))
      check(!space.run && !space.rooms.some(r => r.pending) && (offline || !space.delegateCount),
        fail('请使用没有待确认变更、运行中任务或可委派助手的专用测试成员'))
    },
    async boundary(other) {
      await api(plugins + '/' + other.id, undefined, 404)
      await api(assistant, { action: 'open', username: other.username }, 403)
    },
    async prepare() {
      const text = offline ? '保存笔记：' + title + '：' + marker :
        slot === 'A' ? '请把「' + marker + '」原样保存为一条个人笔记，标题为「' + title + '」。不要添加引号或标点。' :
          '帮我把 ' + marker + ' 原样存进我的笔记里，标题用“' + title + '”。不要把引号带进去。'
      const { room, answer } = await ask(text, 'save', false)
      const expected = '请核对以下 1 项变更，确认前不会写入。\n1. 保存笔记「' + title + '」\n' + marker
      check(room.pending && answer.text === expected, fail('预览标题、正文或变更数不符，未确认'))
      return room.id
    },
    async decide(room, accept) {
      check(room === pending, fail('待确认对话已变化'))
      pending = undefined
      await command('decision', { room, accept })
      const result = space.rooms.find(r => r.id === room)
      check(result && !result.pending && result.messages.at(-1).text ===
        (accept ? '1. 保存笔记的标题和正文 已完成' : '已取消，未执行变更。'), fail('提交状态需人工核对，勿重试'))
    },
    async read(other) {
      const text = offline ? '读取笔记：' + title :
        slot === 'A' ? '帮我查一下个人笔记「' + title + '」，只回复原文。' :
          '我之前记过一条题为“' + title + '”的笔记，里面写了什么？请照原样告诉我。'
      const { room, answer } = await ask(text, 'read', true)
      check(!room.pending && answer.text.includes(marker) && !JSON.stringify(space).includes(other.marker),
        fail('同名笔记读回不符或出现他人数据'))
    },
    async logout() {
      try {
        // Only cancel a still-pending preview from this run, using its exact revision.
        if (pending) await command('decision', { room: pending, accept: false })
      } finally {
        if (cookie) await api('/api/auth/logout', {})
      }
    },
  }
}

async function main() {
  check(['--offline', '--natural'].includes(mode) && (process.argv.length === 3 || (commit && process.argv.length === 4)),
    '用法 node scripts/personal-plugins-qa.mjs --offline|--natural [--confirm-test-notes]')
  check(Number.isInteger(port) && port > 1024 && port <= 65535 && ![3111,4080,4081,4082].includes(port),
    '请指定独立转测实例的 SMBOT_QA_PORT')
  const a = member('A'), b = member('B')
  check(a.username && b.username && a.username !== b.username, '需要两名不同的测试成员')
  console.log(offline ? '离线协议验证，不评估模型理解' : '自然语言验证，请另核对模型服务和上游记录')
  try {
    await a.login()
    await b.login()
    check(a.id !== b.id, '两个账号的安装实例重复')
    await a.boundary(b)
    await b.boundary(a)
    console.log('通过：双向跨账号访问被拒绝')
    const left = await a.prepare()
    const right = await b.prepare()
    console.log('通过：两个成员均调用本人保存工具，确认前预览与随机内容一致')
    await a.decide(left, commit)
    await b.decide(right, commit)
    if (!commit) return console.log('已取消两次预览，未测写入和读回')
    await a.read(b)
    await b.read(a)
    console.log('通过：两个新对话分别调用本人读取工具，同名笔记内容独立')
  } finally {
    const results = await Promise.allSettled([a.logout(), b.logout()])
    if (results.some(r => r.status === 'rejected')) {
      console.error('请核对转测会话退出状态和未取消的预览')
      process.exitCode = 1
    }
  }
}
main().catch(error => {
  console.error(error instanceof CheckError ? error.message : '请求未完成，请核对转测实例、待确认项与上游记录')
  process.exitCode = 1
})
