import { island } from '@/lib/island'
import { Component, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Alert, AlertTitle, AlertDescription } from '@/components/reui/alert'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ThemeProvider } from '@/components/theme-provider'
import './index.css'

// 发布时旧页面可能仍引用已移除的分包。短时间内最多刷新一次，避免断网时循环重载。
window.addEventListener('vite:preloadError', () => {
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

createRoot(document.getElementById('root')!).render(
  <ThemeProvider forcedTheme={island ? 'dark' : undefined}>
    <PageRecovery><App /></PageRecovery>
  </ThemeProvider>,
)
