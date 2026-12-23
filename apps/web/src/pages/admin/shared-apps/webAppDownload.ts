export { releaseZip } from './webAppZip'

export function saveZip(bytes: Uint8Array, filename: string) {
  const url = URL.createObjectURL(new Blob([Uint8Array.from(bytes)], { type: 'application/zip' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename.replace(/[^\p{L}\p{N}_.-]/gu, '_')
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 30000)
}
