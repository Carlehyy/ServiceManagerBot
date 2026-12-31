import katex from 'katex'
import 'katex/dist/katex.min.css'
import css from 'katex/dist/katex.min.css?inline'

// An SVG image cannot load page fonts. Embed just the local WOFF2 faces used
// by the equation, without sending its content to a conversion service.
const fonts = new Map<string, Promise<string>>()
function dataUrl(path: string) {
  const url = new URL(path, document.baseURI)
  if (url.protocol === 'data:') return path
  if (url.origin !== location.origin) throw Error('font')
  if (!fonts.has(path)) {
    const load = fetch(url).then(async response => {
      if (!response.ok) throw Error('font')
      const bytes = new Uint8Array(await response.arrayBuffer())
      return 'data:font/woff2;base64,' + btoa(Array.from(bytes, n => String.fromCharCode(n)).join(''))
    })
    fonts.set(path, load)
    load.catch(() => fonts.delete(path))
  }
  return fonts.get(path)!
}

async function stylesheet(root: HTMLElement) {
  const used = new Set(Array.from(root.querySelectorAll('span'), node => getComputedStyle(node).fontFamily.split(',')[0].replace(/["']/g, '')))
  const faces: string[] = []
  const layout = css.replace(/@font-face\s*\{[^}]*\}/g, rule => { faces.push(rule); return '' })
  const embedded = await Promise.all(faces.map(async rule => {
    const family = rule.match(/font-family:\s*["']?([\w-]+)/)?.[1]
    if (!family || !used.has(family)) return ''
    const path = rule.match(/url\(["']?([^"')]+)["']?\)\s*format\(["']?woff2/)?.[1]
    if (!path) throw Error('font')
    return rule.replace(/src:.*?}/, 'src:url(' + await dataUrl(path) + ') format("woff2")}')
  }))
  return embedded.join('') + layout
}

export async function equation(source: string, displayMode: boolean) {
  const box = document.createElement('div')
  box.style.cssText = 'display:inline-block;white-space:nowrap;font-size:32px;line-height:1.25;padding:5px;color:black'
  katex.render(source, box, {
    output: 'html', displayMode, trust: false, throwOnError: true, strict: 'error', maxExpand: 500, maxSize: 20,
  })
  const style = document.createElement('style')
  const rule = '.katex-display{margin:0}'
  // Measure only trusted renderer output. Nothing from the message is inserted as HTML.
  const host = document.createElement('div')
  host.style.cssText = 'position:fixed;left:-100000px;top:0;visibility:hidden;width:max-content'
  host.setAttribute('aria-hidden', 'true')
  host.append(box)
  document.body.append(host)
  try {
    const display = box.querySelector<HTMLElement>('.katex-display')
    if (display) display.style.margin = '0'
    const sheet = await stylesheet(box)
    await document.fonts.ready
    const width = Math.ceil(box.scrollWidth), height = Math.ceil(box.scrollHeight)
    if (!width || !height || width > 5000 || height > 1600) throw Error('size')
    box.remove()
    style.textContent = sheet + rule
    box.prepend(style)
    const markup = new XMLSerializer().serializeToString(box)
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
      '"><foreignObject width="100%" height="100%">' + markup + '</foreignObject></svg>'
    return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)
  } finally { host.remove() }
}
