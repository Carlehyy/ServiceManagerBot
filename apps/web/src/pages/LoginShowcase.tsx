import { memo, useEffect, useState } from 'react'
import { Quote } from 'lucide-react'
import { Avatar } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Carousel, CarouselContent, CarouselItem, type CarouselApi } from '@/components/ui/carousel'
import { ChannelLogo } from './admin/channels/ChannelLogo'

const capabilities = [
  {
    name: '数字员工', portrait: '0% 0%', features: '助手共享 · 多会话',
    title: '一次配置，团队共享 AI 助手',
    description: '助手在你的电脑上运行。共享给同事后，他们打开浏览器就能用，无需重复安装。每个人都能按任务分开对话，随时接着聊。',
  },
  {
    name: '知识治理', portrait: '50% 0%', features: '全文检索 · 分级共享',
    title: '查团队知识，答案有出处',
    description: '输入问题，检索团队资料中的相关段落。核对合同编号或条款时，还能逐字匹配，直接查看原文。',
  },
  {
    name: '项目管理', portrait: '100% 0%', features: '甘特图 · 项目日历',
    title: '一次更新，团队同步进度',
    description: '成员只需更新自己的任务，负责人就能在甘特图上看排期、在日历里查交付日期，省去逐人收集进度的时间。',
  },
  {
    name: '轻量应用', portrait: '0% 100%', features: '应用市场 · 版本管理',
    title: '工具随时更新，团队入口不变',
    description: '把自制的网页工具发布到应用市场，同事打开就能用。升级或回退版本，原有链接和共享设置都保留。',
  },
  {
    name: '智能路由', portrait: '50% 100%', features: '规则分派 · 执行追踪',
    title: '告警自动分派，决策留给你',
    description: '按自定义规则把告警交给对应的 AI 助手分析。每次处理都有记录，需要你确认的事项会单独列出。',
  },
  {
    name: '开放社区', portrait: '100% 100%', features: '优秀实践 · 多媒体分享',
    title: '一次排障，留下可复用的解法',
    description: '把排障过程写成图文指南，配上演示视频。下次同事遇到相似问题，搜关键词就能找到团队验证过的解决方案。',
  },
]

// 两束曲线在画面两侧交错。路径只生成一次，光带整体由 CSS 驱动。
const ribbons = (
  <svg className="signin-ribbons" viewBox="0 0 800 900" preserveAspectRatio="none" fill="none" aria-hidden>
    <defs>
      <linearGradient id="signin-warm">
        <stop stopColor="var(--banner-gold)" stopOpacity=".08" />
        <stop offset=".38" stopColor="var(--banner-coral)" stopOpacity=".88" />
        <stop offset=".58" stopColor="var(--banner-pink)" stopOpacity=".94" />
        <stop offset="1" stopColor="var(--banner-violet)" stopOpacity="0" />
      </linearGradient>
      <linearGradient id="signin-cool">
        <stop stopColor="var(--banner-blue)" stopOpacity="0" />
        <stop offset=".32" stopColor="var(--banner-mint)" stopOpacity=".36" />
        <stop offset=".58" stopColor="var(--banner-purple)" stopOpacity=".86" />
        <stop offset="1" stopColor="var(--banner-blue)" stopOpacity=".08" />
      </linearGradient>
    </defs>
    <g stroke="url(#signin-warm)" strokeWidth="1.35">
      {Array.from({ length: 44 }, (_, i) => {
        const t = 1 - (1 - i / 43) ** 1.5
        return <path key={i} opacity={.24 + .012 * i}
          d={`M-230 ${365 + 248*t} C25 ${356 + 212*t} 140 ${597 - 125*t} 324 ${540 - 133*t}
            C508 ${483 - 141*t} 678 ${451 - 218*t} 850 ${423 - 105*t} S1030 420 1100 440`} />
      })}
    </g>
    <g stroke="url(#signin-cool)" strokeWidth="1.2">
      {Array.from({ length: 34 }, (_, i) => {
        const t = i / 33
        return <path key={i} opacity={.18 + .01 * i}
          d={`M-230 ${510 + 80*t} C40 ${417 + 149*t} 200 ${520 - 14*t} 350 ${529 - 88*t}
            C500 ${538 - 71*t} 625 ${591 - 35*t} 895 ${474 + 66*t} L1100 520`} />
      })}
    </g>
  </svg>
)

function CapabilityCarousel() {
  const [api, setApi] = useState<CarouselApi>()
  const [active, setActive] = useState(0)
  useEffect(() => {
    if (!api) return
    const select = () => setActive(api.selectedScrollSnap())
    select()
    api.on('select', select).on('reInit', select)
    return () => { api.off('select', select).off('reInit', select) }
  }, [api])

  useEffect(() => {
    if (!api) return
    const autoplay = window.matchMedia('(min-width: 64rem) and (prefers-reduced-motion: no-preference)')
    const timer = window.setInterval(() => {
      if (autoplay.matches && !document.hidden && !api.rootNode().parentElement?.matches(':hover, :focus-within')) {
        api.scrollNext()
      }
    }, 10_000)
    return () => window.clearInterval(timer)
  }, [api])

  return (
    <Carousel aria-label="平台核心能力" aria-roledescription="轮播" className="hidden min-w-0 lg:block"
      setApi={setApi} opts={{ loop: true, align: 'center', breakpoints: { '(prefers-reduced-motion: reduce)': { duration: 0 } } }}>
      <CarouselContent className="-ml-3 py-1.5">
        {capabilities.map(({ name, portrait, features, title, description }, index) => (
          <CarouselItem key={name} className="basis-[max(16rem,43%)] pl-3" aria-roledescription="场景" aria-hidden={index !== active}>
            <div className="signin-slide" data-active={index === active}>
              <Card className="flex-1">
                <CardContent className="flex flex-1 flex-col justify-between gap-6">
                  <div className="flex flex-col gap-3 pt-3">
                    <h3 className="text-base font-semibold tracking-tight text-balance">{title}</h3>
                    <p className="text-sm leading-relaxed text-pretty text-muted-foreground">{description}</p>
                  </div>
                  <div className="flex items-center gap-2.5 pb-4">
                    <Avatar size="lg" aria-hidden>
                      <span className="signin-companion size-full" style={{ backgroundPosition: portrait }} />
                    </Avatar>
                    <div className="flex-1">
                      <p className="font-medium">{name}</p>
                      <p className="text-xs text-muted-foreground">{features}</p>
                    </div>
                    <Quote aria-hidden className="size-8 fill-muted text-muted" />
                  </div>
                </CardContent>
              </Card>
            </div>
          </CarouselItem>
        ))}
      </CarouselContent>
      <div className="flex justify-center pt-2">
        {capabilities.map(({ name }, index) => (
          <Button key={name} variant="ghost" size="icon-xs" type="button" aria-label={`展示${name}`}
            aria-pressed={index === active} onClick={() => api?.scrollTo(index)}>
            <span className="signin-dot" />
          </Button>
        ))}
      </div>
    </Carousel>
  )
}

export const LoginShowcase = memo(function LoginShowcase() {
  return (
    <aside className="signin-showcase" aria-label="平台介绍">
      {ribbons}
      <header className="relative flex flex-col items-center gap-4 px-6 text-center lg:gap-5">
        <h2 className="flex items-center gap-2 font-semibold sm:gap-3">
          <span className="signin-companion size-12 shrink-0 lg:size-14" aria-hidden />
          <span className="signin-wordmark">企业智能协作平台</span>
        </h2>
        <div className="flex flex-col gap-3">
          <p className="text-lg font-medium tracking-tight sm:text-xl lg:text-2xl">让 AI 成为团队的一员</p>
          <p className="text-banner-muted text-xs leading-5 sm:text-sm lg:text-base lg:leading-6">
            连接数字员工、团队知识和项目任务<br />
            按照团队的工作方式，搭建专属协作空间
          </p>
        </div>
      </header>
      <CapabilityCarousel />
      <div className="relative hidden flex-col items-center gap-3 text-sm lg:flex">
        <div className="flex items-center gap-2" role="img" aria-label="支持微信、飞书、钉钉和 Discord">
          <ChannelLogo kind="wechat" /><ChannelLogo kind="feishu" />
          <ChannelLogo kind="dingtalk" /><ChannelLogo kind="discord" />
        </div>
        <p className="text-banner-muted">在常用的消息工具里，也能与助手对话</p>
      </div>
    </aside>
  )
})
