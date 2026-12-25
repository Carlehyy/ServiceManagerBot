import { type RefObject, useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowRight, ArrowUp, ArrowUpRight, Maximize2, Menu, Pause, Play, Sparkles, X } from 'lucide-react'
import { Spike } from '@/components/layout'
import { ThemeToggle } from '@/components/theme-toggle'
import { Button } from '@/components/ui/button'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { DialogContent } from '@/components/dialog-content'
import { Dialog, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { HomeDemo } from './HomeDemo'
import agent from '@/assets/home/agent.mp4'
import wiki from '@/assets/home/wiki.mp4'
import plan from '@/assets/home/plan.mp4'
import apps from '@/assets/home/apps.mp4'
import movie from '@/assets/home/team.mp4'
import poster from '@/assets/home/team.jpg'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ChannelLogo } from './admin/channels/ChannelLogo'
import { sources } from './admin/channels/channelApi'
import bloom from '@/assets/home/bloom.jpg'
import pages from '@/assets/home/pages.jpg'
import path from '@/assets/home/path.jpg'
import blocks from '@/assets/home/blocks.jpg'

const sections = [
  ['#products', '核心功能'], ['#examples', '交互演示'], ['#channels', '消息接入'],
]

const products = [
  { name: '数字员工', href: '/digital-employee', art: bloom, title: 'Agent', recording: agent, description: '用 AI 整理割接安排' },
  { name: '知识治理', href: '/knowledge', art: pages, title: 'Wiki', recording: wiki, description: '检索回退条件与原文' },
  { name: '项目管理', href: '/todo', art: path, title: 'Plan', recording: plan, description: '用甘特图更新任务进度' },
  { name: '轻量应用', href: '/apps', art: blocks, title: 'Apps', recording: apps, description: '计算工单截止时间' },
]

function HomeHeader() {
  const marker = useRef<HTMLDivElement>(null)
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => setScrolled(!entry.isIntersecting))
    observer.observe(marker.current!)
    return () => observer.disconnect()
  }, [])
  return <>
    <div ref={marker} className="absolute top-0 size-8" aria-hidden />
    <header className={`fixed inset-x-0 top-0 z-20 flex items-center justify-between gap-2 px-4 py-4 transition-colors sm:px-8 ${scrolled ? 'bg-background' : 'home-banner'}`}>
      <a href="#top" className="flex items-center gap-2 text-base font-semibold tracking-tight sm:text-lg">
        <Spike />企业智能协作平台
      </a>
      <nav className="hidden flex-1 gap-8 font-medium md:flex md:ps-12" aria-label="主页导航">
        {sections.map(([href, label]) => <a key={href} href={href} className="hover:underline underline-offset-4">{label}</a>)}
      </nav>
      <div className="flex items-center gap-1 sm:gap-3">
        <ThemeToggle modeOnly />
        <Button asChild className="rounded-full sm:w-24"><a href="/">进入平台</a></Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="icon" variant="ghost" className="md:hidden" aria-label="主页导航"><Menu /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {sections.map(([href, label]) => <DropdownMenuItem key={href} asChild><a href={href}>{label}</a></DropdownMenuItem>)}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  </>
}

// 使用本地无声影片。不可见时暂停，减少动态效果或解码失败时保留封面。
type FilmRef = RefObject<HTMLVideoElement | null>

function useFilm(film: FilmRef, paused: boolean) {
  const [unavailable, setUnavailable] = useState(false)
  useEffect(() => {
    const video = film.current
    if (!video) return
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let visible = false
    const sync = () => {
      if (reduced.matches || paused || document.hidden || !visible) {
        video.pause()
        return
      }
      video.play().catch(error => {
        if (error.name !== 'AbortError') setUnavailable(true)
      })
    }
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync() })
    observer.observe(video)
    reduced.addEventListener('change', sync)
    document.addEventListener('visibilitychange', sync)
    return () => {
      observer.disconnect()
      reduced.removeEventListener('change', sync)
      document.removeEventListener('visibilitychange', sync)
      video.pause()
    }
  }, [film, paused, unavailable])
  return { unavailable, onError: () => setUnavailable(true) }
}

function Hero() {
  const [paused, setPaused] = useState(false)
  const film = useRef<HTMLVideoElement>(null)
  const { unavailable, onError } = useFilm(film, paused)

  return <section className="home-banner home-hero" aria-label="平台介绍">
    {unavailable
      ? <div className="home-film bg-cover bg-center" style={{ backgroundImage: `url(${poster})` }} aria-hidden />
      : <video className="home-film" ref={film} muted loop playsInline preload="none" poster={poster} src={movie}
          aria-hidden onError={onError} />}
    <div className="relative flex w-full flex-col items-center gap-8 text-center sm:gap-12">
      <div className="flex flex-col items-center gap-4">
        <h1 className="flex items-center justify-center font-semibold tracking-tight">
          让<span className="sr-only"> AI </span>
          <svg className="home-sign" viewBox="0 0 160 110" fill="currentColor" aria-hidden>
            <path d="M2 87C24 92 58 40 95 13Q106 6 105 15C100 38 72 82 82 95C84 98 88 98 91 96C86 105 69 106 69 92C69 73 84 43 91 27C60 58 25 103 6 96Q0 94 2 87Z" />
            <path d="M30 68Q79 51 114 56Q121 57 117 61Q73 60 35 75Q27 77 30 68ZM110 26Q124 19 154 18Q162 19 157 23L142 26Q124 55 109 85L133 81Q141 83 133 86Q104 92 88 96Q82 95 88 90L97 87Q107 65 132 27Q106 34 110 26Z" />
          </svg>
          成为团队的一员
        </h1>
        <p className="text-base sm:text-xl">共享 AI 助手、团队知识和实用工具，<br className="sm:hidden" />一起推进每一次交付</p>
      </div>
      <div className="home-actions flex w-full max-w-lg items-center justify-between gap-2 rounded-full p-2 ps-5">
        <span className="flex items-center gap-2 text-left sm:text-base"><Sparkles aria-hidden className="size-4 shrink-0" />一条告警，AI 会怎么处理？</span>
        <Button asChild size="lg" className="rounded-full sm:w-32">
          <a href="#examples"><Play aria-hidden data-icon="inline-start" />看演示</a>
        </Button>
      </div>
    </div>
    <div className="relative flex flex-wrap justify-center gap-3">
      <Button variant="secondary" asChild size="lg" className="w-32 sm:w-44">
        <a href="#products">探索功能<ArrowDown aria-hidden data-icon="inline-end" /></a>
      </Button>
      <Button variant="secondary" asChild size="lg" className="w-32 sm:w-44">
        <a href="/digital-employee">体验数字员工<ArrowUpRight aria-hidden data-icon="inline-end" /></a>
      </Button>
    </div>
    {!unavailable && <div className="absolute right-5 bottom-6 sm:right-10 motion-reduce:hidden">
      <Button type="button" size="icon" variant="secondary" className="rounded-full" aria-label={paused ? '播放背景动画' : '暂停背景动画'}
        onClick={() => setPaused(value => !value)}>{paused ? <Play /> : <Pause />}</Button>
    </div>}
  </section>
}

// 只挂载当前卡片的录屏，移开即卸载，下次从第一帧开始。
function ProductRecording({ src, film, paused }: { src: string; film: FilmRef; paused: boolean }) {
  const { unavailable, onError } = useFilm(film, paused)
  const [ready, setReady] = useState(false)
  if (unavailable) return null
  return <video ref={film} className="home-preview absolute inset-0 size-full object-contain"
    src={src} muted loop playsInline preload="auto" data-ready={ready}
    onLoadedData={() => setReady(true)} onError={onError} />
}

function RecordingDialog({ name, src, preview, open, setOpen }: {
  name: string
  src: string
  preview: FilmRef
  open: boolean
  setOpen: (open: boolean) => void
}) {
  const player = useRef<HTMLVideoElement>(null)
  const [failed, setFailed] = useState(false)
  function change(next: boolean) {
    if (!next && player.current && preview.current && preview.current.readyState > 0) {
      player.current.pause()
      preview.current.currentTime = player.current.currentTime
    }
    setFailed(false)
    setOpen(next)
  }
  return <Dialog open={open} onOpenChange={change}>
    <DialogTrigger asChild>
      <Button type="button" variant="secondary" size="sm" className="absolute right-6 bottom-8"
        aria-label={`放大查看${name}录屏`}><Maximize2 data-icon="inline-start" />放大</Button>
    </DialogTrigger>
    <DialogContent className="sm:max-w-[min(68rem,calc(100%-2rem))]">
      <DialogHeader>
        <DialogTitle>{name}操作实录</DialogTitle>
        <DialogDescription>园区网络升级 · 模拟数据</DialogDescription>
      </DialogHeader>
      {failed ? <div role="alert" className="flex items-center justify-center gap-3">
        录屏加载失败
        <Button type="button" variant="outline" onClick={() => setFailed(false)}>重试</Button>
      </div> : <video ref={player} className="aspect-[11/7] max-h-[calc(100dvh-9rem)] w-full" aria-label={`${name}操作实录`}
        src={src} controls muted loop playsInline autoPlay onError={() => setFailed(true)}
        onLoadedMetadata={event => { event.currentTarget.currentTime = preview.current?.currentTime ?? 0 }} />}
    </DialogContent>
  </Dialog>
}

export function ProductGallery({ active, setActive }: {
  active: string | null
  setActive: (href: string | null) => void
}) {
  const preview = useRef<HTMLVideoElement>(null)
  const [enlarged, setEnlarged] = useState(false)
  useEffect(() => {
    if (!active || enlarged) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setActive(null)
    }
    document.addEventListener('keydown', dismiss)
    return () => document.removeEventListener('keydown', dismiss)
  }, [active, setActive, enlarged])

  return <div className="home-gallery flex flex-wrap gap-y-4">
    {products.map(({ name, href, art, description, title, recording }) => (
      <div key={href} className="home-product relative grid min-w-0 px-2" data-preview={active === href}
        onPointerEnter={event => { if (!enlarged && event.pointerType === 'mouse') setActive(href) }}
        onPointerLeave={event => { if (!enlarged && event.pointerType === 'mouse') setActive(null) }}
        onBlur={event => {
          // 弹窗通过 Portal 渲染，关闭时只处理卡片自身的焦点离开。
          const card = event.currentTarget
          if (!enlarged && card.contains(event.target) && !card.contains(event.relatedTarget)) setActive(null)
        }}>
        <a href={href} className="grid min-w-0"
          onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setActive(href) }}>
          <Card>
            <CardHeader className="gap-3">
              <div className="home-cover relative grid place-items-center overflow-hidden" aria-hidden>
                <div className="home-art absolute inset-0 bg-cover bg-center"
                  style={{ backgroundImage: `url(${art})` }} />
                <span className="home-word relative font-semibold tracking-tight">{title}</span>
                {active === href && <ProductRecording src={recording} film={preview} paused={enlarged} />}
              </div>
              <CardTitle className="flex items-center justify-between">{name}<ArrowUpRight className="size-4" aria-hidden /></CardTitle>
              <CardDescription><span className={`block min-h-[2lh] text-balance ${active === href ? 'pe-20' : ''}`}>{description}</span></CardDescription>
            </CardHeader>
          </Card>
        </a>
        {active === href && <RecordingDialog name={name} src={recording} preview={preview}
          open={enlarged} setOpen={setEnlarged} />}
        <Button type="button" variant="secondary" size="icon" className="home-preview-toggle absolute top-6 right-8 rounded-full"
          aria-label={`${name}演示`} aria-pressed={active === href}
          onClick={() => setActive(active === href ? null : href)}>
          {active === href ? <X /> : <Play />}
        </Button>
      </div>
    ))}
  </div>
}

function Products() {
  const [active, setActive] = useState<string | null>(null)
  return <section id="products" className="home-products">
    <div className="home-section flex flex-col gap-8">
      <div className="flex flex-col items-center gap-3 text-center">
        <h2 className="home-heading">一个团队，四种协作方式</h2>
        <p className="text-base">园区网络升级的操作实录（模拟数据）</p>
      </div>
      <ProductGallery active={active} setActive={setActive} />
    </div>
  </section>
}

function Channels() {
  return <section id="channels" className="home-section grid items-center gap-8 md:grid-cols-2">
    <h2 className="home-heading">团队在哪里，<br />助手就在哪里</h2>
    <div className="flex flex-col items-start gap-6">
      <p className="text-base leading-7 text-muted-foreground">
        在微信、飞书、钉钉或 Discord 里和助手对话。也可以接入 MQTT 和 Webhook，让设备和业务系统把消息交给助手。
      </p>
      <ul className="flex flex-wrap gap-x-5 gap-y-4 sm:gap-x-7">
        {(['wechat', 'feishu', 'dingtalk', 'discord', 'mqtt', 'webhook'] as const).map(kind => (
          <li key={kind} className="flex flex-col items-center gap-2"><ChannelLogo kind={kind} />{sources[kind].name}</li>
        ))}
      </ul>
      <Button asChild className="rounded-full"><a href="/users">接入消息网关<ArrowRight data-icon="inline-end" aria-hidden /></a></Button>
    </div>
  </section>
}

function Footer() {
  return <footer className="home-footer">
    <div className="home-section grid grid-cols-2 gap-8 md:grid-cols-[2fr_1fr_1fr_auto]">
      <div className="col-span-2 flex flex-col gap-4 md:col-span-1">
        <a href="#top" className="flex items-center gap-2 text-lg font-semibold"><Spike />企业智能协作平台</a>
        <p className="text-banner-muted">让 AI 成为团队的一员</p>
      </div>
      <nav aria-label="产品" className="flex flex-col items-start gap-3">
        <span className="font-medium">产品</span>
        {products.map(({ name, href }) => <a key={name} href={href}>{name}</a>)}
      </nav>
      <nav aria-label="更多能力" className="flex flex-col items-start gap-3">
        <span className="font-medium">更多能力</span>
        <a href="/smart-routing">智能路由</a>
        <a href="/community#best-practices">优秀实践</a>
        <a href="/integrations">外部集成</a>
        <a href="/assistants">助手管理</a>
      </nav>
      <a href="#top" className="flex items-center gap-1 self-start"><ArrowUp className="size-4" aria-hidden />回到顶部</a>
    </div>
  </footer>
}

export default function Home() {
  useEffect(() => {
    // 分包加载完后再定位直接打开的分区链接。
    const section = sections.find(([href]) => href === location.hash)
    if (section) document.getElementById(section[0].slice(1))?.scrollIntoView()
  }, [])
  return <div id="top">
    <title>企业智能协作平台</title>
    <HomeHeader />
    <main>
      <Hero />
      <Products />
      <HomeDemo />
      <Channels />
    </main>
    <Footer />
  </div>
}
