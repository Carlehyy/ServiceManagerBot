import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { MAP_SECTIONS } from '../labels'

function sectionFromHash(): string | null {
  const id = window.location.hash.slice(1)
  return MAP_SECTIONS.some(section => section.id === id) ? id : null
}

/**
 * 页顶分区导航：吸顶，随滚动联动高亮。
 * 作战地图保持单页面，分区入口放在这里，不进侧栏二级菜单。
 */
export function SectionNav() {
  const ref = useRef<HTMLElement>(null)
  const pinRef = useRef<(id: string) => void>(() => {})
  // 静态渲染（测试环境没有 window）时落在第一个分区。
  const [active, setActive] = useState(() => (typeof window === 'undefined' ? null : sectionFromHash()) ?? MAP_SECTIONS[0].id)

  useEffect(() => {
    const scroller = document.getElementById('admin-main')
    let frame = 0
    let pinnedUntil = 0
    const measure = () => {
      // 分区标题过了吸顶导航以下才算「到达」。
      const line = (ref.current?.offsetHeight ?? 48) + 32
      let current = MAP_SECTIONS[0].id
      for (const { id } of MAP_SECTIONS) {
        const el = document.getElementById(id)
        if (el && el.getBoundingClientRect().top <= line) current = id
      }
      // 页面滚到底时，末尾较短的分区到不了顶部，直接算到达。
      if (scroller && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) {
        current = MAP_SECTIONS[MAP_SECTIONS.length - 1].id
      }
      setActive(current)
    }
    const onScroll = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        if (performance.now() >= pinnedUntil) measure()
      })
    }
    // 点击或深链跳转后先把目标分区钉住，等滚动停下再交还给滚动联动。
    pinRef.current = id => {
      setActive(id)
      pinnedUntil = performance.now() + 700
    }
    const onHash = () => {
      const id = sectionFromHash()
      if (id) pinRef.current(id)
    }
    measure()
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onScroll)
    window.addEventListener('hashchange', onHash)
    return () => {
      cancelAnimationFrame(frame)
      scroller?.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onScroll)
      window.removeEventListener('hashchange', onHash)
    }
  }, [])

  return <nav ref={ref} aria-label="作战地图分区"
    className="sticky top-0 z-20 -mx-4 -mt-8 border-b border-border bg-background/90 backdrop-blur sm:-mx-6 lg:-mx-8"
  >
    <ul className="flex items-center gap-1 overflow-x-auto px-4 sm:px-6 lg:px-8">
      {MAP_SECTIONS.map(({ id, label, icon: Icon }) => {
        const current = active === id
        return <li key={id} className="shrink-0">
          <a href={`#${id}`} aria-current={current ? 'location' : undefined}
            onClick={() => pinRef.current(id)}
            className={cn(
              'flex h-11 items-center gap-2 border-b-2 px-3 text-sm font-medium whitespace-nowrap transition-colors',
              current ? 'border-primary text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            <Icon className="size-4" aria-hidden />{label}
          </a>
        </li>
      })}
    </ul>
  </nav>
}
