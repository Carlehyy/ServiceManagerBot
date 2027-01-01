import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AssistantLauncher, assistantState, heatLevel, type Activity } from './assistant-launcher'
import { AssistantCat } from './assistant-cat'
import { TooltipProvider } from './ui/tooltip'

describe('超级助理常驻入口', () => {
  const delegated = { run: { state: 'running' as const, text: '私人问题' }, executor: { name: '执行者姓名' } }
  const activity: Activity = { today: '2026-12-24', counts: [...Array(27).fill(0), 9] }
  function render(compact: boolean, name = '团团', status: Parameters<typeof assistantState>[0] = delegated, sending = true) {
    return renderToStaticMarkup(createElement(TooltipProvider, null, createElement(AssistantLauncher, {
      name, compact, retry: () => {}, activity, state: assistantState(status, sending), mode: 'minimized', trigger: { current: null }, toggle: () => {},
    })))
  }
  it('发送请求先显示处理中，服务端排队和连接异常优先，结束后恢复待命', () => {
    expect(assistantState({}, true)).toBe('running')
    expect(assistantState({ run: { state: 'queued' } }, true)).toBe('queued')
    expect(assistantState(null, true)).toBe('unavailable')
    expect(assistantState({}, false)).toBe('idle')
  })
  it.each([true, false])('收起侧栏 %s 时仍可继续对话，只展示委派状态', compact => {
    const html = render(compact)
    expect(html).toContain('团团')
    expect(html).not.toContain('小满')
    expect(html).toContain('叼去了')
    expect(html).toContain('继续对话')
    expect(html).not.toContain(delegated.run.text)
    expect(html).not.toContain(delegated.executor.name)
    expect(html.match(/<button\b/g)).toHaveLength(compact ? 1 : 2)
  })
  it('默认标题、心情和按天分级的工作投入', () => {
    const html = render(false, '')
    expect(html).toContain('>超级助理</div>')
    expect(render(false)).toContain('>团团</div>')
    expect(html).not.toContain('我是小满')
    expect(html.match(/data-level="0"/g)).toHaveLength(27)
    expect(html).toContain('data-level="4"')
    expect(html).toContain('今天 · 9 轮')
    expect(render(true)).not.toContain('data-level')
    expect([0, 1, 2, 3, 4, 7, 8, 29].map(heatLevel)).toEqual([0, 1, 2, 2, 3, 3, 4, 4])
  })
  it.each([
    ['排队时伏低盯着', { run: { state: 'queued' as const } }, true, 'stalk', '盯着呢'],
    ['处理时蓄势待发', {}, true, 'hunt', '追着呢'],
    ['委派时叼着走开', delegated, true, 'carry', '叼去了'],
    ['连不上时躲进纸箱', null, true, 'box', '躲起来了'],
    ['空闲时端坐', {}, false, 'idle', '惬意'],
  ] as const)('%s', (_, status, sending, pose, mood) => {
    for (const compact of [true, false]) {
      const html = render(compact, '团团', status, sending)
      expect(html).toContain(`data-pose="${pose}"`)
      expect(html).toContain(mood)
    }
  })
  it('不再用人的情绪词给猫贴心情', () => {
    const html = [render(false, '团团', delegated, true), render(false, '团团', {}, true), render(false, '团团', null, true), render(false, '团团', { run: { state: 'queued' } }, true)].join()
    for (const word of ['干劲十足', '兴奋', '有点慌', '期待']) expect(html).not.toContain(word)
  })
  it('吃东西和摸够了都睁着眼，睡着了才闭眼', () => {
    const cat = (pose: 'snack' | 'enough' | 'nap' | 'wash') =>
      renderToStaticMarkup(createElement(AssistantCat, { pose }))
    for (const pose of ['snack', 'enough'] as const) {
      expect(cat(pose)).toContain(`data-pose="${pose}"`)
      expect(cat(pose)).toContain('cat-eyes')
      expect(cat(pose)).not.toContain('Q0 5 6 0')
    }
    expect(cat('nap')).not.toContain('cat-eyes')
    expect(cat('nap')).toContain('Q0 5 6 0')
    expect(cat('wash')).toContain('Q0 -6 6 1')
  })
  function parts(root: DefaultTreeAdapterTypes.ParentNode, name: string): DefaultTreeAdapterTypes.Element[] {
    return root.childNodes.flatMap(child => {
      if (!('attrs' in child)) return []
      const classes = child.attrs.find(attr => attr.name === 'class')?.value.split(' ')
      return classes?.includes(name) ? [child] : parts(child, name)
    })
  }
  it('洗脸有抬起的前爪，踩奶时每只爪子带着自己的趾线', () => {
    const wash = parseFragment(renderToStaticMarkup(createElement(AssistantCat, { pose: 'wash' })))
    expect(parts(wash, 'cat-wash')).toHaveLength(1)
    expect(parts(wash, 'cat-lick')).toHaveLength(1)
    const knead = parseFragment(renderToStaticMarkup(createElement(AssistantCat, { pose: 'knead' })))
    const paws = parts(knead, 'cat-knead')
    expect(paws).toHaveLength(2)
    for (const paw of paws) {
      expect(paw.childNodes.some(node => 'attrs' in node && node.attrs.some(a => a.name === 'fill' && a.value === 'none'))).toBe(true)
    }
  })
  it.each(['stretch', 'stalk', 'hunt'] as const)('%s 的两只前爪贴地，不随后胯抬起，也不被铃铛挡住', pose => {
    const full = parseFragment(renderToStaticMarkup(createElement(AssistantCat, { pose })))
    const [hips] = parts(full, 'cat-hips')
    const [legs] = parts(full, 'cat-forelegs')
    expect(parts(legs, 'cat-mitten')).toHaveLength(2)
    expect(parts(hips, 'cat-forelegs')).toHaveLength(0)
    expect(parts(full, 'cat-mitten')).toHaveLength(2)
    expect(parts(full, 'cat-collar')).toHaveLength(0)
  })
  it('蓄势时尾根随后胯一起动，头和前爪不动；观察时只摆低尾', () => {
    const hunt = parseFragment(renderToStaticMarkup(createElement(AssistantCat, { working: true })))
    const [hips] = parts(hunt, 'cat-hips')
    expect(parts(hips, 'cat-pounce-tail')).toHaveLength(1)
    expect(parts(hips, 'cat-head')).toHaveLength(0)
    expect(parts(hips, 'cat-mitten')).toHaveLength(0)
    expect(parts(hunt, 'cat-tail-low')).toHaveLength(0)
    const stalk = parseFragment(renderToStaticMarkup(createElement(AssistantCat, { pose: 'stalk' })))
    expect(parts(stalk, 'cat-tail-low')).toHaveLength(1)
    expect(parts(stalk, 'cat-pounce-tail')).toHaveLength(0)
  })
  it.each(['gift', 'carry'] as const)('%s 四爪分两组交替迈步，鱼跟着头动，收起侧栏只保留头像', pose => {
    const full = parseFragment(renderToStaticMarkup(createElement(AssistantCat, { pose })))
    const [head] = parts(full, 'cat-nod')
    expect(parts(head, 'cat-gift')).toHaveLength(1)
    expect(parts(full, 'cat-step')).toHaveLength(4)
    expect(parts(full, 'cat-alternate')).toHaveLength(2)
    const icon = renderToStaticMarkup(createElement(AssistantCat, { pose, portrait: true }))
    expect(icon).not.toContain('cat-gift')
    expect(icon).not.toContain('cat-step')
  })
})
