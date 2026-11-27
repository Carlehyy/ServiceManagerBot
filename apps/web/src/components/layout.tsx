import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** 品牌标记：绿色圆形 + 星芒 (内联 SVG) */
export function Spike({ size = 28, className }: { size?: number; className?: string }) {
  return <svg width={size} height={size} viewBox="0 0 28 28" fill="none" aria-hidden className={className}>
    <circle cx="14" cy="14" r="14" fill="#30a83c" />
    {[0, 45, 90, 135].map(a => <path key={a} d="M14 6.5v15" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" transform={`rotate(${a} 14 14)`} />)}
  </svg>
}

export const Brand = ({ className }: { className?: string }) =>
  <span className={cn('flex items-center gap-2 text-lg leading-none font-bold whitespace-nowrap', className)}><Spike />服务经理 Bot 后台</span>

export function PageHead({ title, desc, right }: { eyebrow?: string; title: string; desc?: string; right?: ReactNode }) {
  return <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
    <div>
      <h1 className="text-2xl leading-tight">{title}</h1>
      {desc && <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{desc}</p>}
    </div>
    {right}
  </div>
}

export function Footer() {
  return <footer className="border-t bg-card px-6 py-6 text-sm text-muted-foreground">
    <div className="mx-auto flex max-w-[1200px] flex-wrap items-center gap-4">
      <Brand className="text-base text-foreground" /><span>{import.meta.env.VITE_BOT_ADMIN_ONLY === '1' ? '服务经理 Bot 后台' : '服务经理 Bot 后台 · 采集器仍可在顶部切换使用'}</span>
    </div>
  </footer>
}

/** 代码窗口 (JSON 树 / 日志 / 原始 JSON)：冷灰底 + 发丝边框 */
export function CodeWindow({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('overflow-auto rounded-md border bg-code p-3 font-mono text-[12.5px] leading-relaxed text-code-foreground', className)}>{children}</div>
}
