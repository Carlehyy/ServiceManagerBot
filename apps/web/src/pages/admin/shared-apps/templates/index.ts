import { strToU8, zipSync } from 'fflate'
import brief from './AI.md?raw'
import html from './calculator.html?raw'
import htmlGuide from './calculator.md?raw'

// Explicit paths keep the downloaded files independent of local build output.
const sources = import.meta.glob<string>('./vite/{app.json,index.html,main.ts,pack.mjs,package.json,README.md,style.css.txt,tsconfig.json,vite.config.mjs}', {
  query: '?raw', import: 'default', eager: true,
})

export function templateZip(kind: 'html' | 'vite'): Uint8Array {
  const files: Record<string, Uint8Array> = { 'AI.md': strToU8(brief) }
  if (kind === 'html') {
    files['index.html'] = strToU8(html)
    files['README.md'] = strToU8(htmlGuide)
  } else {
    for (const [path, source] of Object.entries(sources)) {
      files[path.slice('./vite/'.length).replace(/\.txt$/, '')] = strToU8(source)
    }
  }
  return zipSync(files)
}
