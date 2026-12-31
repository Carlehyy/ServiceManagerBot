import { island } from '@/lib/island'
import { Component, lazy, Suspense, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Alert, AlertTitle, AlertDescription } from '@/components/reui/alert'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ThemeProvider } from '@/components/theme-provider'
import { chunkPrefetchInFlight } from '@/lib/route-chunks'
import { installPageDeparture, isPageDeparting } from '@/lib/page-departure'
import './index.css'

// 发布时旧页面可能仍引用已移除的分包。短时间内最多刷新一次，避免断网时循环重载。
window.addEventListener('vite:preloadError', (event) => {
  // WebKit 可能在整页跳转中取消分包下载，旧页面自动刷新会打断新导航。
  if (isPageDeparting()) { event.preventDefault(); return }
  // 预取（悬停、聚焦、身份确认前的提前下载）失败不刷新：用户并没有要进入那个页面，
  // 真正进入时再按下面的逻辑处理。阻止默认行为后 Vite 也不会把它当成加载错误抛出。
  if (chunkPrefetchInFlight()) { event.preventDefault(); return }
  const key = 'smbot:asset-retry'
  try {
    if (Date.now() - Number(sessionStorage.getItem(key)) < 60_000) return
    sessionStorage.setItem(key, String(Date.now()))
    window.location.reload()
  } catch { /* 禁用存储时由错误边界提供手动重试。 */ }
})

class PageRecovery extends Component<{ children: ReactNode }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    return <main className="mx-auto flex max-w-lg flex-col gap-4 p-6">
      <Alert variant="destructive"><AlertTitle>页面加载失败</AlertTitle>
        <AlertDescription>请检查网络连接后重新加载。已保存的会话仍可查看。</AlertDescription>
      </Alert>
      <Button onClick={() => window.location.reload()}>重新加载</Button>
    </main>
  }
}

// 只有 Web 宣传页独立展示。工作区深链和灵动岛仍由 App 处理登录与角色分流。
const Home = lazy(() => import('./pages/Home'))
const showHome = !island && /^\/home\/?$/.test(window.location.pathname)
if (!showHome && !island) installPageDeparture()

createRoot(document.getElementById('root')!).render(
  <ThemeProvider forcedTheme={island ? 'dark' : undefined}>
    <PageRecovery>
      {showHome ? <Suspense fallback={<p role="status">正在加载平台主页…</p>}><Home /></Suspense> : <App />}
    </PageRecovery>
  </ThemeProvider>,
)
