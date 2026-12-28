import { createElement, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AcpCwdInput } from './AcpCwdInput'
import {
  DIRECTORY_AUTO_LOAD_LIMIT,
  directoryKey,
  failedDirectoryEntry,
  loadedDirectoryEntry,
  loadingDirectoryEntry,
  type DirectoryBrowserState,
} from './acpDirectoryBrowser'

type CwdProps = ComponentProps<typeof AcpCwdInput>

function render(patch: Partial<CwdProps> = {}) {
  const props: CwdProps = {
    id: 'acp-create-cwd',
    value: 'C:\\work',
    onChange: vi.fn(),
    hostId: 'dev',
    online: true,
    disabled: false,
    className: 'font-mono',
    spellCheck: false,
    placeholder: 'C:\\work\\project',
    'aria-describedby': 'acp-create-cwd-description',
  }
  return renderToStaticMarkup(createElement(AcpCwdInput, { ...props, ...patch }))
}

function button(html: string, label: string) {
  const match = (html.match(/<button\b.*?<\/button>/gs) ?? []).find(item => item.includes(label))
  expect(match, `没有找到「${label}」按钮`).toBeDefined()
  return match!
}

function inputTag(html: string) {
  const match = (html.match(/<input\b[^>]*>/) ?? [])[0]
  expect(match, '没有找到输入框').toBeDefined()
  return match!
}

const DRIVES = [{ name: 'C:', path: 'C:\\' }, { name: 'D:', path: 'D:\\' }]
const WORK = [{ name: 'work', path: 'C:\\work' }, { name: 'Users', path: 'C:\\Users' }]
const PROJECTS = [{ name: 'project-a', path: 'C:\\work\\project-a' }, { name: 'project-b', path: 'C:\\work\\project-b' }]

/** 展开到 C:\work，用户目录可用；C:\ 与 C:\work 都已加载。 */
function loadedState(patch: Partial<DirectoryBrowserState> = {}): DirectoryBrowserState {
  return {
    epoch: 0,
    hostId: 'dev',
    open: true,
    home: 'C:\\Users\\demo',
    cache: {
      [directoryKey('dev', null)]: loadedDirectoryEntry(DRIVES),
      [directoryKey('dev', 'C:\\')]: loadedDirectoryEntry(WORK),
      [directoryKey('dev', 'C:\\work')]: loadedDirectoryEntry(PROJECTS),
    },
    expanded: { 'C:\\': true, 'C:\\work': true },
    ...patch,
  }
}

describe('工作目录输入框', () => {
  it('默认收起，只渲染输入框与「浏览」按钮，说明与表单属性保持原样', () => {
    const html = render()
    expect(html).toContain('id="acp-create-cwd"')
    expect(html).toContain('value="C:\\work"')
    expect(html).toContain('placeholder="C:\\work\\project"')
    expect(html).toContain('aria-describedby="acp-create-cwd-description"')
    expect(html).toContain('spellCheck="false"')
    expect(html).toContain('font-mono')
    const browse = button(html, '浏览')
    expect(browse).toContain('aria-expanded="false"')
    expect(browse).toContain('aria-controls="acp-create-cwd-browser"')
    expect(browse).not.toContain('disabled=""')
    expect(html).not.toContain('此电脑')
    expect(html).not.toContain('用户目录')
  })

  it('电脑离线时按钮禁用并说明可以继续手输，说明行并入输入框的描述', () => {
    const html = render({ online: false })
    expect(button(html, '浏览')).toContain('disabled=""')
    expect(html).toContain('id="acp-create-cwd-hint"')
    expect(html).toContain('这台电脑当前未连接，连上后可以浏览；也可以直接输入完整路径')
    expect(html).toContain('aria-describedby="acp-create-cwd-description acp-create-cwd-hint"')
    expect(html).not.toContain('此电脑')
    expect(inputTag(html)).not.toContain('disabled=""')
    // 调用方传入的说明（含错误 id）原样保留，只在后面补上提示行。
    const withError = render({ online: false, 'aria-describedby': 'acp-create-cwd-description acp-create-cwd-error' })
    expect(withError).toContain('aria-describedby="acp-create-cwd-description acp-create-cwd-error acp-create-cwd-hint"')
  })

  it('电脑正在检测或安装环境时禁用浏览，仍可继续手输', () => {
    const html = render({ busy: true })
    expect(button(html, '浏览')).toContain('disabled=""')
    expect(html).toContain('id="acp-create-cwd-hint"')
    expect(html).toContain('这台电脑正在检测或安装环境，完成后再浏览；也可以直接输入完整路径')
    expect(html).toContain('aria-describedby="acp-create-cwd-description acp-create-cwd-hint"')
    expect(inputTag(html)).not.toContain('disabled=""')
    expect(html).not.toContain('此电脑')
  })

  it('没选电脑或整体禁用时按钮不可用，也不显示离线说明', () => {
    const empty = render({ hostId: '' })
    expect(button(empty, '浏览')).toContain('disabled=""')
    expect(empty).not.toContain('这台电脑当前未连接')
    const locked = render({ disabled: true })
    expect(button(locked, '浏览')).toContain('disabled=""')
  })

  it('所选电脑消失（hostId 为空）时不渲染浏览区，不会留下一直转圈的骨架', () => {
    const html = render({ hostId: '', defaultOpen: true })
    expect(html).not.toContain('此电脑')
    expect(html).not.toContain('id="acp-create-cwd-browser"')
    expect(button(html, '浏览')).toContain('disabled=""')
  })

  it('展开后按层级渲染已加载的盘符与目录，展开状态与当前选择都可读', () => {
    const html = render({ value: 'C:\\work\\project-a', initialState: loadedState() })
    for (const text of ['此电脑', '用户目录', 'C:\\Users\\demo', 'C:', 'D:', 'work', 'Users', 'project-a', 'project-b']) {
      expect(html).toContain(text)
    }
    expect(html).toContain('id="acp-create-cwd-browser"')
    const drive = button(html, '>C:<')
    expect(drive).toContain('aria-expanded="true"')
    expect(drive).not.toContain('aria-current')
    const work = button(html, 'work')
    expect(work).toContain('aria-expanded="true"')
    expect(work).not.toContain('aria-current')
    const current = button(html, 'project-a')
    expect(current).toContain('aria-expanded="false"')
    expect(current).toContain('aria-current="true"')
    expect(current).toContain('bg-muted')
    // 收起的分支显示向右的箭头，展开的显示向下；文件夹图标同步切换。
    expect(current).toMatch(/lucide-chevron-right/)
    expect(work).toMatch(/lucide-chevron-down/)
    expect(work).toMatch(/lucide-folder-open/)
    // 被截断的长名称可以在悬停时看到全名。
    expect(current).toContain('title="project-a"')
    expect(html).toContain('title="C:\\Users\\demo"')
  })

  it('定位视图呈现输入的目录和子项，提供回到整台电脑的入口', () => {
    const html = render({ initialState: loadedState({ location: 'C:\\work' }) })
    expect(button(html, '定位')).not.toContain('disabled=""')
    expect(button(html, '此电脑')).not.toContain('disabled=""')
    expect(html).toContain('C:\\work')
    expect(html).toContain('project-a')
    expect(html).not.toContain('用户目录')
    expect(html).not.toContain('>D:<')
  })

  it('加载中的目录在真实行位置铺骨架并播报', () => {
    const state = loadedState({
      cache: {
        [directoryKey('dev', null)]: loadedDirectoryEntry(DRIVES),
        [directoryKey('dev', 'C:\\')]: loadingDirectoryEntry(),
      },
    })
    const html = render({ initialState: state })
    expect(html).toContain('role="status"')
    expect(html).toContain('正在读取目录')
    expect(html.match(/data-slot="skeleton"/g)?.length).toBeGreaterThan(0)
    expect(html).not.toContain('没有子文件夹')

    // 刚展开、请求还没排上（idle）时同样先铺骨架，不能先闪一行空目录文案。
    const idle = loadedState({
      cache: {
        [directoryKey('dev', null)]: loadedDirectoryEntry(DRIVES),
        [directoryKey('dev', 'C:\\')]: {
          status: 'idle', entries: [], total: 0, nextOffset: null, loadingMore: false, retryOffset: 0, error: null,
        },
      },
    })
    const idleHtml = render({ initialState: idle })
    expect(idleHtml).toContain('正在读取目录')
    expect(idleHtml).not.toContain('没有子文件夹')
  })

  it('空目录给出一行弱化说明', () => {
    const state = loadedState({
      expanded: { 'C:\\': true, 'C:\\work': true },
      cache: {
        [directoryKey('dev', null)]: loadedDirectoryEntry(DRIVES),
        [directoryKey('dev', 'C:\\')]: loadedDirectoryEntry(WORK),
        [directoryKey('dev', 'C:\\work')]: loadedDirectoryEntry([]),
      },
    })
    expect(render({ initialState: state })).toContain('没有子文件夹')
  })

  it('失败时在目录位置内联显示后端文案与重试按钮，离线和需升级用不同语气', () => {
    const notFound = loadedState({
      cache: {
        [directoryKey('dev', null)]: loadedDirectoryEntry(DRIVES),
        [directoryKey('dev', 'C:\\')]: failedDirectoryEntry({ tone: 'destructive', message: '这个目录不存在或已被移动', code: 'directory_not_found', status: 404 }),
      },
    })
    const html = render({ initialState: notFound })
    expect(html).toContain('这个目录不存在或已被移动')
    expect(button(html, '重试')).not.toContain('disabled=""')
    expect(html).toContain('border-destructive/30')

    const offline = loadedState({
      cache: {
        [directoryKey('dev', null)]: failedDirectoryEntry({ tone: 'info', message: '这台电脑未连接', code: 'daemon_host_offline', status: 409 }),
      },
    })
    const offlineHtml = render({ initialState: offline })
    expect(offlineHtml).toContain('这台电脑未连接')
    expect(offlineHtml).toContain('border-info/30')

    // 离线、整体禁用或电脑被占用时不会再发请求，重试按钮随之禁用，避免一直转圈。
    expect(button(render({ online: false, initialState: notFound }), '重试')).toContain('disabled=""')
    expect(button(render({ disabled: true, initialState: notFound }), '重试')).toContain('disabled=""')
    expect(button(render({ busy: true, initialState: notFound }), '重试')).toContain('disabled=""')
  })

  it('还有下一页时列表末尾出现「加载更多」', () => {
    const state = loadedState({
      cache: {
        [directoryKey('dev', null)]: loadedDirectoryEntry(DRIVES),
        [directoryKey('dev', 'C:\\')]: loadedDirectoryEntry(WORK, { total: 400, nextOffset: 200 }),
      },
    })
    const html = render({ initialState: state })
    expect(button(html, '加载更多')).not.toContain('disabled=""')
    // 续页入口以带标记的滚动区为交叉观察的根；标记丢了不会报错，只会悄悄退回“按钮露出来才续页”。
    expect(html).toContain('data-browser-scroll=""')
  })

  it('没有下一页时不出现「加载更多」', () => {
    expect(render({ initialState: loadedState() })).not.toContain('加载更多')
  })

  it('已加载条目到达自动续页上限后，「加载更多」仍可点并带手动加载的说明', () => {
    const folders = (count: number) => Array.from({ length: count }, (_, index) => ({ name: `folder-${index}`, path: `C:\\work\\folder-${index}` }))
    const withRows = (count: number) => loadedState({
      cache: { ...loadedState().cache, [directoryKey('dev', 'C:\\work')]: loadedDirectoryEntry(folders(count), { total: 3000, nextOffset: count }) },
    })
    expect(button(render({ initialState: withRows(DIRECTORY_AUTO_LOAD_LIMIT - 200) }), '加载更多')).not.toContain('手动加载')
    const capped = button(render({ initialState: withRows(DIRECTORY_AUTO_LOAD_LIMIT) }), '加载更多')
    expect(capped).toContain('手动加载')
    expect(capped).not.toContain('disabled=""')
  })

  it('可以把浏览区初始化为展开，用于静态渲染测试', () => {
    const html = render({ defaultOpen: true })
    expect(button(html, '浏览')).toContain('aria-expanded="true"')
    expect(html).toContain('此电脑')
    expect(html).toContain('role="status"')
    // Frame 必须允许被压缩，否则 min-height:auto 会按内容高度撑开，内部滚动就失效了。
    expect(html).toContain('style="min-height:0"')
  })
})
