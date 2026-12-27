import { parseFragment, type DefaultTreeAdapterMap } from "parse5"
import { SaxesParser } from "saxes"
import type { Content, Material, MediaKind, Source } from "./types.js"

const richTags = new Set(
  "p br h1 h2 h3 h4 h5 h6 ul ol li pre code em i strong b s u a blockquote figure figcaption sub sup table thead tbody tfoot tr th td caption hr kbd mark dl dt dd".split(
    " ",
  ),
)
const discard = new Set(
  "script style template iframe noscript object embed form svg math aside nav footer button canvas dialog".split(" "),
)
export function safeUrl(value: unknown, base?: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 2048) return ""
  try {
    const u = new URL(value, base)
    if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return ""
    return u.href
  } catch {
    return ""
  }
}

export function decorative(url: string, alt = "") {
  if (!url) return true
  const path = new URL(url).pathname
  return (
    /(?:^|[\/_.-])(?:avatar|logo|emoji|sprite|icon|spacer|pixel|tracker|tracking|transparent|placeholder|favicon|1x1|qrcode|qr-code|qr_code|weixin-qrcode|wechat-share|ads?)(?:[\/_.-]|$)|[.]svg$/i.test(
      path,
    ) || /二维码|扫码关注|广告位|\bqr[ _-]?code\b|^(?:头像|广告|logo|avatar|icon|emoji)$/i.test(alt.trim())
  )
}
function containsMedia(nodes: Content[]): boolean {
  return nodes.some((c) => typeof c !== "string" && (c.index !== undefined || (!!c.nodes && containsMedia(c.nodes))))
}
type Element = DefaultTreeAdapterMap["element"]

// Only remove explicit widgets and short, standalone calls to action. A paywall
// preview, article about subscriptions, or tutorial containing code is still content.
export function promotion(node: Element) {
  if (["pre", "code", "kbd", "samp"].includes(node.tagName)) return false
  const labels = node.attrs
    .filter((a) => ["id", "class", "data-testid", "data-component"].includes(a.name))
    .map((a) => a.value)
    .join(" ")
  if (
    /(?:^|\s)(?:pw-offer|pw-plan|subscription-button|subscribe-(?:box|banner|button|form|cta|widget)|newsletter-(?:signup|form|box|banner|cta|widget)|promo-(?:banner|box|card)|adslot|adsbygoogle|sponsor-box|feed-actions|feed-thread|related-articles|related-posts|news-group-section|outbrain|taboola)(?:$|[\s_-])/i.test(
      labels,
    )
  )
    return true
  if (node.tagName === "article" && /(?:^|\s)card--is-link(?:\s|$)/i.test(labels)) return true
  if (!["p", "a", "div", "section", "span", "strong", "h2", "h3"].includes(node.tagName)) return false
  // An anonymous image following a standalone account label is often a QR code.
  if (["p", "div", "span"].includes(node.tagName) && node.childNodes.length <= 8) {
    const children = node.childNodes
    const label = children
      .map((c) => ("value" in c ? c.value : ""))
      .join("")
      .trim()
    if (
      /^(?:微信公众号|公众号|微信扫码关注|扫码关注)[：:]?$/.test(label) &&
      children.every((c) => "value" in c || ("tagName" in c && ["img", "br"].includes(c.tagName)))
    )
      return true
  }
  let text = ""
  function short(el: Element, depth: number): boolean {
    if (depth > 3 || el.childNodes.length > 12) return false
    for (const c of el.childNodes) {
      if ("tagName" in c && c.tagName === "svg") continue
      if ("value" in c) text += c.value
      else if (
        "tagName" in c &&
        (!["span", "a", "b", "strong", "i", "em", "br", "small"].includes(c.tagName) || !short(c, depth + 1))
      )
        return false
      if (text.length > 150) return false
    }
    return true
  }
  if (!short(node, 0)) return false
  const line = text
    .replace(/[\u200B\u2060]/g, "")
    .replace(/\s+/g, " ")
    .trim()
  if (/^h[23]$/.test(node.tagName) && /^related (posts|articles)$/i.test(line)) return true
  if (node.tagName === "a") {
    const parent = node.parentNode
    if (
      parent &&
      "tagName" in parent &&
      ["p", "li", "span", "strong", "em"].includes(parent.tagName) &&
      parent.childNodes.some((c) => c !== node && ("tagName" in c || ("value" in c && c.value.trim())))
    )
      return false
    if (
      /^(?:contact sales|get in touch|scroll to continue|request a demo|start (?:your )?free trial|联系销售|预约演示|立即试用)$/i.test(
        line,
      )
    )
      return true
  }
  return (
    /^(?:advertisement|sponsored content|subscribe now|choose (?:monthly|annual) plan|already a subscriber\? sign in|广告位?|订阅我们|立即订阅|扫码关注)[.!！。]?$/i.test(
      line,
    ) ||
    /^(?:(?:subscribe|sign up) (?:to|for) (?:our|the|my) (?:[\w-]+ ){0,3}newsletter\b|扫码关注(?:我们|公众号|微信公众号)|关注(?:我的|我们的)?微信公众号[，：,]|点击下方卡片关注)/i.test(
      line,
    )
  )
}

export function rich(
  html: string | DefaultTreeAdapterMap["childNode"][],
  base: string,
  extra: Material["media"],
  cover = "",
  clean = true,
) {
  const media: Material["media"] = []
  const text: string[] = []
  let size = 0,
    ended = false,
    remaining = 100000
  function attach(kind: MediaKind, raw: string, alt = ""): Content[] {
    const url = safeUrl(raw, base)
    if (kind === "image" && decorative(url, alt)) return []
    if (!url || media.length >= 20 || media.some((m) => m.url === url)) return []
    const index = media.push({ kind, url }) - 1
    return [{ tag: kind, index, alt: alt.slice(0, 120) }]
  }
  function walk(node: DefaultTreeAdapterMap["childNode"], depth: number, literal = false): Content[] {
    if (ended || remaining <= 0 || depth > 24 || ++size > 3000) return []
    if (node.nodeName === "#text" && "value" in node) {
      const value = node.value.slice(0, remaining)
      remaining -= value.length
      text.push(value)
      return [value]
    }
    if (!("tagName" in node)) return []
    const attr = (name: string) => node.attrs.find((a) => a.name === name)?.value ?? ""
    const tag = node.tagName === "div" && /(?:^|\s)mermaid(?:\s|$)/.test(attr("class")) ? "pre" : node.tagName
    if (
      (clean && !literal && promotion(node)) ||
      attr("aria-hidden") === "true" ||
      node.attrs.some((a) => a.name === "hidden") ||
      /(?:^|[\s_-])(?:sr-only|ads?|advertisement|sponsored|avatar|recommendations?|related-posts|comments?|share-buttons?|social-links|copy-code|qrcode|sidebar|post-footer)(?:$|[\s_-])/i.test(
        attr("class") + " " + attr("id"),
      )
    )
      return []
    if (
      typeof html !== "string" &&
      /^h[1-6]$/.test(tag) &&
      node.childNodes.some(
        (c) =>
          "value" in c &&
          /^(keep reading|related (posts|articles)|相关推荐|相关阅读|推荐阅读|猜你喜欢)$/i.test(c.value.trim()),
      )
    ) {
      ended = true
      return []
    }
    if (tag === "iframe") {
      const href = safeUrl(attr("src"), base)
      if (!href) return []
      const u = new URL(href)
      const yt = u.pathname.match(/^\/embed\/([A-Za-z0-9_-]{11})$/)
      const bv = u.searchParams.get("bvid")
      const target =
        yt && /^(www\.)?youtube(-nocookie)?\.com$/.test(u.hostname)
          ? "https://www.youtube.com/watch?v=" + yt[1]
          : u.hostname === "player.bilibili.com" && bv && /^BV[\w]{10}$/.test(bv)
            ? "https://www.bilibili.com/video/" + bv
            : ""
      return target ? [{ tag: "a", href: target, nodes: ["在原站观看视频"] }] : []
    }
    if (discard.has(tag)) return []
    if (tag === "img") {
      const tiny = ["width", "height"].some((k) => /^\d+(?:px)?$/.test(attr(k)) && parseInt(attr(k), 10) <= 32)
      if (tiny) return []
      const srcset = attr("data-srcset") || attr("srcset")
      const src = [
        attr("data-original"),
        attr("data-src"),
        attr("data-lazy-src"),
        attr("src"),
        srcset.split(",").pop()?.trim().split(/\s/)[0],
      ].find((v) => safeUrl(v, base) && !decorative(safeUrl(v, base)))
      return attach("image", src || "", attr("alt"))
    }
    if (tag === "video" || tag === "audio") {
      const sources = node.childNodes.flatMap((c) =>
        "tagName" in c && c.tagName === "source"
          ? c.attrs.filter((a) => a.name === "src" || a.name === "data-src").map((a) => a.value)
          : [],
      )
      const src = [attr("src"), attr("data-src"), ...sources].find(
        (v) => safeUrl(v, base) && !/[.](?:m3u8|mpd)(?:[?#]|$)/i.test(v),
      )
      if (src) return attach(tag, src)
      return tag === "video" ? attach("image", attr("poster")) : []
    }
    const verbatim = literal || tag === "pre" || tag === "code"
    const nodes = node.childNodes.flatMap((n) => walk(n, depth + 1, verbatim))
    if (!richTags.has(tag)) return nodes
    if (
      clean &&
      !verbatim &&
      ["p", "a", "ul", "ol", "li"].includes(tag) &&
      nodes.every((n) => typeof n === "string" && !n.trim())
    )
      return []
    if (tag === "a") {
      const href = safeUrl(attr("href"), base)
      if (containsMedia(nodes)) return nodes
      const ext = href ? new URL(href).pathname.split(".").pop()?.toLowerCase() : ""
      if (ext && /^(mp4|webm|mov|mp3|m4a|ogg|wav|flac)$/.test(ext))
        return [...nodes, ...attach(/^(mp4|webm|mov)$/.test(ext) ? "video" : "audio", href)]
      return href ? [{ tag, href, nodes }] : nodes
    }
    return [{ tag, nodes }]
  }
  const roots = typeof html === "string" ? parseFragment(html.slice(0, 80000)).childNodes : html
  const nodes = roots.flatMap((n) => walk(n, 0))
  for (const m of extra) nodes.push(...attach(m.kind, m.url))
  const image = safeUrl(cover, base)
  if (image && !media.some((m) => m.kind === "image")) nodes.unshift(...attach("image", image))
  const index = media.findIndex((m) => m.kind === "image" && m.url === image)
  return {
    nodes,
    media,
    ...(index >= 0 ? { cover: index } : {}),
    text: text.join(" ").replace(/\s+/g, " ").trim().slice(0, 24000),
  }
}

export function canRead(source: Source, m: Pick<Material, "url" | "withdrawn">) {
  return (
    !m.withdrawn &&
    source.mode === "report" &&
    !source.internal &&
    !source.hasKey &&
    !source.key &&
    !source.mediaAuth &&
    (source.fetchArticle ?? source.format === "rss") &&
    m.url.startsWith("https://")
  )
}

type Raw = Record<string, unknown>
const str = (x: unknown) => (typeof x === "string" ? x.trim() : "")
function get(o: unknown, path: string): unknown {
  for (const key of path.split(".")) {
    if (!o || typeof o !== "object" || !Object.hasOwn(o, key)) return
    o = (o as Raw)[key]
  }
  return o
}
export function mapping(input: string): Record<string, string> {
  const map: unknown = JSON.parse(input.trim() || "{}")
  if (
    !map ||
    typeof map !== "object" ||
    Array.isArray(map) ||
    Object.entries(map).some(
      ([key, v]) =>
        !"items id title url publishedAt content image audio video withdrawn".split(" ").includes(key) ||
        typeof v !== "string" ||
        !/^[\p{L}\d_.-]{1,120}$/u.test(v),
    )
  )
    throw Error()
  return map as Record<string, string>
}

function rss(input: string) {
  const xml = new SaxesParser()
  const rows: Raw[] = []
  let depth = 0,
    entry = 0,
    field = "",
    buffer = "",
    current: Raw = {},
    attachments: Material["media"] = []
  let feed = false
  xml.on("doctype", () => {
    throw Error()
  })
  xml.on("opentag", (tag) => {
    if (++depth > 48) throw Error()
    const name = tag.name.toLowerCase()
    if (depth === 1) feed = ["rss", "feed", "rdf:rdf"].includes(name)
    if (!entry && ["item", "entry"].includes(name)) {
      entry = depth
      current = {}
      attachments = []
      return
    }
    if (!entry) return
    if (depth === entry + 1) {
      field = name
      buffer = ""
    }
    const a = tag.attributes
    if (name === "link" && a.href && (!a.rel || a.rel === "alternate")) current.url = a.href
    if (["enclosure", "media:content", "media:thumbnail"].includes(name) || a.rel === "enclosure") {
      const url = a.url || a.href || ""
      const kind = name === "media:thumbnail" ? "image" : a.medium || a.type?.split("/")[0]
      if (kind === "image" || kind === "video" || kind === "audio") attachments.push({ kind, url })
    }
    if (depth > entry + 1) {
      // Inline XHTML in Atom. Reconstruct only tags and attributes used by the safe reader.
      if (richTags.has(name) || ["img", "audio", "video", "source"].includes(name)) {
        const attrs = ["src", "alt", "href"]
          .filter((k) => a[k])
          .map((k) => k + '="' + a[k]!.replaceAll("&", "&amp;").replaceAll('"', "&quot;") + '"')
        buffer += "<" + name + " " + attrs.join(" ") + ">"
      } else buffer += " "
    }
  })
  xml.on("text", (s) => {
    if (entry) buffer += s
  })
  xml.on("cdata", (s) => {
    if (entry) buffer += s
  })
  xml.on("closetag", (tag) => {
    const name = tag.name.toLowerCase()
    if (entry && depth > entry + 1 && (richTags.has(name) || name === "audio" || name === "video") && name !== "br")
      buffer += "</" + name + ">"
    if (entry && depth === entry + 1 && buffer.trim()) current[field] = buffer.trim()
    if (depth === entry) {
      rows.push({ ...current, attachments })
      entry = 0
    }
    depth--
  })
  xml.write(input).close()
  if (!feed) throw Error()
  return rows
}

export function parseFeed(source: Source, raw: string, now: number) {
  const map = mapping(source.mapping)
  const root = source.format === "json" ? JSON.parse(raw) : rss(raw)
  const rows = map.items ? get(root, map.items) : Array.isArray(root) ? root : (root?.items ?? root?.data)
  if (!Array.isArray(rows)) throw Error()
  const items: Material[] = []
  let skipped = 0
  for (const obj of rows.slice(0, 500)) {
    if (!obj || typeof obj !== "object") {
      skipped++
      continue
    }
    const read = (name: string, ...fallback: string[]) =>
      map[name] ? get(obj, map[name]!) : [name, ...fallback].map((k) => obj[k]).find((v) => v != null && v !== "")
    const title = str(read("title")).slice(0, 300)
    const url = safeUrl(read("url", "link", "html_url"), source.url)
    const id = read("id", "guid")
    const external = (str(id) || (typeof id === "number" ? String(id) : url)).slice(0, 2048)
    const withdrawn = read("withdrawn") === true
    if (!external) {
      skipped++
      continue
    }
    const date = read(
      "publishedAt",
      "date_published",
      "published_at",
      "pubdate",
      "published",
      "dc:date",
      "date",
      "updated",
    )
    const t = typeof date === "number" || /^\d{10,13}$/.test(str(date)) ? Number(date) : Date.parse(str(date))
    const time = t < 1e11 ? t * 1000 : t
    const extra: Material["media"] = source.format === "rss" ? obj.attachments : []
    for (const kind of ["image", "audio", "video"] as const) {
      const value = read(kind)
      for (const raw of (Array.isArray(value) ? value : [value]).slice(0, 20))
        if (str(raw)) extra.push({ kind, url: str(raw) })
    }
    const html =
      str(read("content:encoded")) ||
      str(read("content", "content_html", "html", "content_text", "body", "description", "summary"))
    const body = rich(
      html,
      url || source.url,
      extra,
      "",
      !source.internal && !source.key && !source.hasKey && !source.mediaAuth,
    )
    if (
      !withdrawn &&
      (!title ||
        !Number.isFinite(time) ||
        time <= 0 ||
        time > now + 300000 ||
        (!body.text && !body.media.length && !canRead(source, { url, withdrawn })))
    ) {
      skipped++
      continue
    }
    items.push({ external, url, title, time: time || 0, ...body, withdrawn })
  }
  // A tombstone wins over stale copies of the same ID in a single response.
  items.sort((a, b) => Number(b.withdrawn) - Number(a.withdrawn) || b.time - a.time)
  const seen = new Set<string>()
  const unique = items.filter((m) => {
    if (seen.has(m.external)) {
      skipped++
      return false
    }
    seen.add(m.external)
    return true
  })
  return { items: unique, skipped }
}
