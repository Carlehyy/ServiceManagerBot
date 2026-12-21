'use client'

import { createContext, useContext, useEffect, useLayoutEffect, useState } from 'react'
import { ThemeProvider as NextThemesProvider, type ThemeProviderProps } from 'next-themes'

import { resolveSkin, SKIN_STORAGE_KEY, THEME_STORAGE_KEY, type Skin } from '@/lib/theme'

const SkinContext = createContext<{ skin: Skin; setSkin: (value: string) => void }>({
  skin: 'orange', setSkin: () => {},
})

export function useSkin() {
  return useContext(SkinContext)
}

export function ThemeProvider({ children, ...props }: ThemeProviderProps) {
  const [skin, applySkin] = useState(() => resolveSkin(document.documentElement.dataset.skin))

  useLayoutEffect(() => {
    if (skin === 'orange') delete document.documentElement.dataset.skin
    else document.documentElement.dataset.skin = skin
  }, [skin])

  useEffect(() => {
    function sync(event: StorageEvent) {
      if (event.key === SKIN_STORAGE_KEY || event.key === null) applySkin(resolveSkin(event.newValue))
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])

  function setSkin(value: string) {
    const next = resolveSkin(value)
    applySkin(next)
    try {
      localStorage.setItem(SKIN_STORAGE_KEY, next)
    } catch {
      // 浏览器禁用存储时，当前页面仍可换肤。
    }
  }

  return (
    <NextThemesProvider
      attribute="class"
      defaultTheme="light"
      enableSystem
      storageKey={THEME_STORAGE_KEY}
      {...props}
    >
      <SkinContext.Provider value={{ skin, setSkin }}>{children}</SkinContext.Provider>
    </NextThemesProvider>
  )
}
