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

/** 图标按钮，放在所在容器的右上角：登录页、首次改密门禁与工作区顶栏共用同一个入口。 */
export function ThemeToggle({ className }: { className?: string }) {
  const { skin, setSkin } = useSkin()
  const { theme, setTheme } = useTheme()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn('relative', className)}
          aria-label="切换主题"
          title="切换主题"
        >
          <SunIcon className="scale-100 rotate-0 opacity-100 transition-[transform,opacity] duration-200 dark:-rotate-90 dark:scale-75 dark:opacity-0" />
          <MoonIcon className="absolute scale-75 rotate-90 opacity-0 transition-[transform,opacity] duration-200 dark:scale-100 dark:rotate-0 dark:opacity-100" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="bottom" className="min-w-36">
        <DropdownMenuLabel>外观主题</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          aria-label="外观主题"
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
        <DropdownMenuSeparator />
        <DropdownMenuLabel>配色皮肤</DropdownMenuLabel>
        <DropdownMenuRadioGroup aria-label="配色皮肤" value={skin} onValueChange={setSkin}>
          {SKIN_OPTIONS.map(option => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              <CircleIcon aria-hidden data-swatch={option.value} className="fill-current" />
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
