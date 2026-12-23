import { strToU8, zipSync } from 'fflate'
import type { WebPackage } from '../../../../../smbot/src/admin/shared-web-contract.js'

export function releaseZip({ html, icon, ...metadata }: WebPackage) {
  const manifest = { schemaVersion: 1, entry: 'index.html', ...metadata, ...(icon && { icon: 'icon.png' }) }
  const files: Record<string, Uint8Array> = {
    'app.json': strToU8(JSON.stringify(manifest)),
    'index.html': strToU8(html),
  }
  if (icon) files['icon.png'] = Uint8Array.from(atob(icon.slice(icon.indexOf(',') + 1)), c => c.charCodeAt(0))
  return zipSync(files)
}
