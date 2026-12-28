import { z } from "zod"

export const deliveryLimit = 32 * 1024 * 1024
const ignored = /^(?:[.~]|附件$|__pycache__$|node_modules$|eabot_config$|(?:temp|tmp|cache|build|dist|previews?|renders?|thumbnails?|临时|预览|中间产物)(?:$|[._-])|(?:credentials?|secrets?|tokens?|passwords?|id_rsa|api[_-]?key|私钥|密码|密钥)(?:[._-]|$)|(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))/i
export function deliveryPart(part: string) {
  return !!part && part.length <= 255 && !ignored.test(part) && !/[. ]$|[\\/:*?"<>|#\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(part)
}
export function deliveryPath(path: string) {
  return path.length <= 1024 && path.split("/").every(deliveryPart) &&
    /\.[\p{L}0-9]{1,12}$/u.test(path) &&
    !/\.(?:tmp|bak|old|lock|log|db|sqlite3?|part|crdownload|pem|key|p12|pfx|kdbx|env|exe|dll|dylib|so|pyc)$/i.test(path)
}
// External links are owner-initiated reads only. Keep the wire output schema
// relative so an agent cannot trigger automatic uploads from arbitrary paths.
export function externalDelivery(value: string) {
  const drive = /^[a-z]:\//i.test(value)
  if (!drive && !value.startsWith("/")) return
  const root = drive ? value.slice(0,2).toUpperCase() + "\\" : "/"
  const path = value.slice(root.length)
  const parts = path.split("/")
  if (path.length > 4096 || parts.length > 100 || !deliveryPath(parts.pop()!) ||
      !parts.every(part => deliveryPart(part) || /^(?:tmp|temp|build|dist|cache|附件|预览|临时)$/i.test(part))) return
  return { root, path }
}

export const outputs = z.array(z.object({
  path: z.string().max(1024).refine(deliveryPath),
  size: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
})).max(20)
export type Output = z.infer<typeof outputs>[number]

/** Text references are hints for the owner, never permission to upload a file. */
export function deliveryRefs(text: string, cwd: string, ownerLinks = false): string[] {
  const found = new Set<string>()
  if (!cwd) return []
  const root = cwd.replaceAll("\\","/").replace(/\/+$/, "") + "/"
  const windows = /^[a-z]:\//i.test(root) || root.startsWith("//")
  const add = (raw: string, link = false) => {
    if (found.size >= 20 || raw.length > 4096) return
    let value: string
    try { value = decodeURIComponent(raw).replaceAll("\\","/") } catch { return }
    if (value.startsWith("file:///")) value = value.slice(windows ? 8 : 7)
    if (windows ? value.toLowerCase().startsWith(root.toLowerCase()) : value.startsWith(root)) value = value.slice(root.length)
    else value = value.replace(/^\.\//,"")
    if (deliveryPath(value)) found.add(value)
    else if (ownerLinks && link && windows === /^[a-z]:\//i.test(value) && externalDelivery(value)) found.add(value)
  }
  let fence = ""
  for (const line of text.split("\n")) {
    if (found.size >= 20) break
    const mark = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1]
    if (mark) {
      if (!fence) fence = mark
      else if (mark.startsWith(fence) && line.trim() === mark) fence = ""
      continue
    }
    if (fence || line.trimStart().startsWith(">")) continue
    const plain = line.replace(/`([^`]+)`/g, (_, path: string) => {
      if (/^(?:[a-z]:[\\/]|\/|\.\/|file:\/\/\/)/i.test(path)) add(path)
      return " "
    }).replace(/\[[^\]]{1,512}\]\(([^)]{1,4096})\)/g, (_, path: string) => { add(path.trim(), true); return " " })
    if (root === "/") continue
    const normalized = plain.replaceAll("\\","/")
    const source = windows ? normalized.toLowerCase() : normalized
    const target = windows ? root.toLowerCase() : root
    for (let start = source.indexOf(target); start >= 0; start = source.indexOf(target,start + target.length)) {
      if (start && !/[\s：:，。、“"'（(【]/.test(source[start-1]!)) continue
      const file = normalized.slice(start + root.length,start + root.length + 1024)
        .match(/^[^"'<>|，。！？；、：\t]{1,1010}?\.[a-z0-9]{1,12}(?=$|[\s,;!。！？；，、”"’')）】])/i)?.[0]
      if (file) add(root + file)
    }
  }
  return [...found]
}
