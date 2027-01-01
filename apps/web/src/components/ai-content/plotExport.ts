import { downloadContent } from './actions'

export const palette = ['ocean', 'amber', 'leaf', 'iris', 'rose'].map(name =>
  'color-mix(in srgb, var(--color-identity-' + name + ') 82%, var(--foreground))')
export const short = (s: string) => s.length > 6 ? s.slice(0, 5) + '…' : s

// Serialize only the installed chart's SVG. Resolve theme variables locally
// so that the exported plot does not depend on the application's stylesheet.
export function plotSvg(root: HTMLDivElement | null, title: string, source: string, rows?: string[][], labels = rows?.[0].slice(1), caption = false) {
  const svg = root?.querySelector('svg.recharts-surface')
  if (!root || !svg) return
  const copy = svg.cloneNode(true) as SVGSVGElement
  const originals = svg.querySelectorAll('*')
  copy.querySelectorAll('*').forEach((el, i) => {
    const style = getComputedStyle(originals[i]!)
    for (const name of ['fill', 'stroke', 'font-size']) el.setAttribute(name, style.getPropertyValue(name))
  })
  copy.setAttribute('width', String(svg.clientWidth))
  copy.setAttribute('height', String(svg.clientHeight))
  if (rows && labels) {
    copy.querySelectorAll('.invisible').forEach(el => el.classList.remove('invisible'))
    copy.querySelectorAll('.recharts-tooltip-cursor,.recharts-active-dot').forEach(el => el.remove())
    const width = Math.max(svg.clientWidth, 540)
    const top = caption ? -62 : 0
    const height = svg.clientHeight + 24 * (labels.length + 1) - top
    const left = (svg.clientWidth - width) / 2
    copy.setAttribute('viewBox', [left, top, width, height].join(' '))
    copy.setAttribute('width', String(width))
    copy.setAttribute('height', String(height))
    const add = (tag: string, attrs: Record<string, string | number>, text = '') => {
      const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v))
      node.textContent = text
      copy.append(node)
      return node
    }
    const style = getComputedStyle(svg)
    copy.prepend(add('rect', { x: left, y: top, width, height, fill: style.getPropertyValue('--card') }))
    copy.prepend(add('desc', {}, source + '\n' + rows.map(row => row.join('\t')).join('\n')))
    copy.prepend(add('title', {}, title))
    if (caption) {
      const limit = Math.floor((width - 40) / 18)
      const line = Array.from(title)
      const titleText = line.length > limit ? line.slice(0, limit - 1).join('') + '…' : title
      add('text', { x: left + 20, y: -33, fill: style.color, 'font-size': 18, 'font-weight': 600 }, titleText)
      add('text', { x: left + 20, y: -12, fill: style.color, 'font-size': 13 }, source)
    }
    const legends = root.querySelectorAll('[data-series-marker]')
    labels.forEach((name, i) => {
      const y = svg.clientHeight + 20 + i * 24
      add('circle', { cx: left + 20, cy: y - 4, r: 5, fill: getComputedStyle(legends[i]!).color })
      add('text', { x: left + 34, y, fill: style.color, 'font-size': 13 }, name)
    })
  }
  return new XMLSerializer().serializeToString(copy)
}

export function savePlot(...args: Parameters<typeof plotSvg>) {
  const svg = plotSvg(...args)
  if (svg) downloadContent(svg, 'chart.svg', 'image/svg+xml')
}
