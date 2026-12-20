import { useCallback, useEffect, useState } from 'react'
import { PAGE_ANCHOR_EVENT } from '@/lib/router'

/**
 * 页内标签与地址栏锚点同步：标签的 value 同时是锚点 id（如 /community#best-practices）。
 * 切换标签即改写锚点，地址可以刷新、分享，并经浏览器前进、后退回到上一个标签。
 */

/**
 * 地址栏锚点对应的标签：锚点为空回默认标签；锚点是登记过的标签，或以「标签 id/」开头的页内子地址
 * （如优秀实践里的 #best-practices/mine）时选中它。
 * 锚点有值但不是登记过的标签（如壳层「跳到主要内容」的 #admin-main）返回 null，表示不改变当前标签。
 */
export function tabFromHash<T extends string>(hash: string, tabs: readonly T[], fallback: T): T | null {
  const id = hash.replace(/^#/, '')
  if (id === '') return fallback
  return tabs.find(tab => id === tab || id.startsWith(`${tab}/`)) ?? null
}

/** 初次渲染按地址栏锚点选中标签；锚点为空或不是登记过的标签时回落到 fallback。 */
export function parseHashTab<T extends string>(hash: string, tabs: readonly T[], fallback: T): T {
  return tabFromHash(hash, tabs, fallback) ?? fallback
}

/** 地址栏锚点变化的三个来源：点击标签、前进后退，以及壳层经 pushState 改写锚点后的通知。 */
const HASH_CHANGE_EVENTS = ['hashchange', 'popstate', PAGE_ANCHOR_EVENT] as const

/** 监听锚点变化，每次变化把当前锚点交给 onChange；返回取消监听函数。 */
export function subscribeHashChange(onChange: (hash: string) => void): () => void {
  const apply = () => onChange(window.location.hash)
  for (const type of HASH_CHANGE_EVENTS) window.addEventListener(type, apply)
  return () => {
    for (const type of HASH_CHANGE_EVENTS) window.removeEventListener(type, apply)
  }
}

/**
 * 受控标签的当前值与切换函数。初次渲染按地址栏锚点选中；之后锚点变化（前进、后退、
 * 程序跳转）时同步：清空回默认，未登记的锚点不打断当前标签。
 * 切换时先更新界面再改写锚点：改写锚点由浏览器新增一条历史记录。
 */
export function useHashTabs<T extends string>(tabs: readonly T[], fallback: T): readonly [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() =>
    typeof window === 'undefined' ? fallback : parseHashTab(window.location.hash, tabs, fallback))
  // tabs 传模块级常量，引用稳定，监听只注册一次。
  useEffect(() => subscribeHashChange(hash => {
    const next = tabFromHash(hash, tabs, fallback)
    if (next !== null) setValue(next)
  }), [tabs, fallback])
  const select = useCallback((next: T) => {
    setValue(next)
    const target = `#${next}`
    if (window.location.hash !== target) window.location.hash = target
  }, [])
  return [value, select]
}
