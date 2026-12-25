'use client'

import { CircleIcon, MonitorIcon, MoonIcon, SunIcon } from 'lucide-react'
import { useTheme } from 'next-themes'

import { useSkin } from '@/components/theme-provider'
import { SKIN_OPTIONS, THEME_OPTIONS, type ThemePreference } from '@/lib/theme'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

const THEME_ICONS = { light: SunIcon, dark: MoonIcon, system: MonitorIcon } as const

/** 工作区顶栏显示图标与文字：登录页、首次改密门禁与工作区顶栏共用同一个入口。 */
export function ThemeToggle({ className, labeled = false, modeOnly = false }: {
  className?: string
  labeled?: boolean
  modeOnly?: boolean
}) {
  const { skin, setSkin } = useSkin()
  const { theme, setTheme } = useTheme()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size={labeled ? 'sm' : 'icon'}
          className={cn('relative', className)}
          data-theme-toggle=""
          aria-label="切换主题"
          title="切换主题"
        >
          <span className="relative inline-flex" data-icon={labeled ? 'inline-start' : undefined} aria-hidden>
            <SunIcon className="scale-100 rotate-0 opacity-100 transition-[transform,opacity] duration-200 dark:-rotate-90 dark:scale-75 dark:opacity-0" />
            <MoonIcon className="absolute scale-75 rotate-90 opacity-0 transition-[transform,opacity] duration-200 dark:scale-100 dark:rotate-0 dark:opacity-100" />
          </span>
          {labeled && '切换主题'}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="bottom" className="min-w-44">
        <DropdownMenuLabel>选模式</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          aria-label="选模式"
          value={theme}
          onValueChange={(value) => setTheme(value as ThemePreference)}
        >
          <DropdownMenuGroup>
            {THEME_OPTIONS.map((option) => {
              const Icon = THEME_ICONS[option.value]
              return (
                <DropdownMenuRadioItem key={option.value} value={option.value}>
                  <Icon />
                  {option.label}
                </DropdownMenuRadioItem>
              )
            })}
          </DropdownMenuGroup>
        </DropdownMenuRadioGroup>
        {!modeOnly && <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>选配色</DropdownMenuLabel>
          <DropdownMenuRadioGroup aria-label="选配色" value={skin} onValueChange={setSkin}>
            {SKIN_OPTIONS.map(option => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                <CircleIcon aria-hidden data-swatch={option.value} className="size-5 fill-current" />
                {option.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
