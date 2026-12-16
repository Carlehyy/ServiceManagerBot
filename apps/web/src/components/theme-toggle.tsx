'use client'

import { MonitorIcon, MoonIcon, SunIcon } from 'lucide-react'
import { useTheme } from 'next-themes'

import { THEME_OPTIONS, type ThemePreference } from '@/lib/theme'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { SidebarMenuButton } from '@/components/ui/sidebar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

const THEME_ICONS = { light: SunIcon, dark: MoonIcon, system: MonitorIcon } as const

export function ThemeToggle({ className, sidebar = false }: { className?: string; sidebar?: boolean }) {
  const { theme, setTheme } = useTheme()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        {sidebar ? <SidebarMenuButton type="button" aria-label="切换主题" className={className}>
          <MonitorIcon />
          <span>外观主题</span>
        </SidebarMenuButton> : <Button
          type="button"
          variant="ghost"
          size="icon"
          className={cn('relative', className)}
          aria-label="切换主题"
          title="切换主题"
        >
          <SunIcon className="scale-100 rotate-0 opacity-100 transition-[transform,opacity] duration-200 dark:-rotate-90 dark:scale-75 dark:opacity-0" />
          <MoonIcon className="absolute scale-75 rotate-90 opacity-0 transition-[transform,opacity] duration-200 dark:scale-100 dark:rotate-0 dark:opacity-100" />
        </Button>}
      </DropdownMenuTrigger>
      <DropdownMenuContent align={sidebar ? 'start' : 'end'} side={sidebar ? 'top' : 'bottom'} className="min-w-36">
        <DropdownMenuLabel>外观主题</DropdownMenuLabel>
        <DropdownMenuRadioGroup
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
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
