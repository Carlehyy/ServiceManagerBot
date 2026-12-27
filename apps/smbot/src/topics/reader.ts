import { parse, type DefaultTreeAdapterMap } from "parse5"
import { rich, safeUrl, canRead, decorative, promotion } from "./feed.js"
import type { Material, Source, Content } from "./types.js"
import { ImageUnavailable } from "./image-health.js"
import { retryableOrigin, type Transport } from "./transport.js"

export interface Outage {
  article?: boolean
  cover?: boolean
}

type Element = DefaultTreeAdapterMap["element"]

// Prefer the article body over surrounding site chrome, recommendations and comments.
function rank(el: Element) {
  const attr = (name: string) => el.attrs.find((a) => a.name === name)?.value ?? ""
  const labels = (attr("class") + " " + attr("id")).split(/\s+/)
  if (labels.some((x) => ["article-viewer", "cnblogs_post_body"].includes(x))) return 5
  if (
    attr("itemprop") === "articleBody" ||
    labels.some((x) =>
      /^(article[-_]?(body|content)|post[-_]?(body|content)|entry-content|postArticle-content|blogpost-body|rich_media_content)$/.test(
        x,
      ),
    )
  )
    return 4
  if (labels.includes("markdown-body")) return 3
  if (el.tagName === "article") return 2
  if (el.tagName === "main" || attr("role") === "main") return 1
  return 0
}

export function extract(
  page: { html: string; url: string },
  input: Material,
  covers: string[] = [],
): Material | undefined {
  const root = parse(page.html)
  const stack = [...root.childNodes].reverse()
  let best = 0,
    body: Element | undefined
  let visited = 0
  while (stack.length && ++visited <= 45000) {
    const node = stack.pop()!
    if (!("tagName" in node)) continue
    if (
      promotion(node) ||
      ["script", "style", "template", "noscript", "svg", "aside", "footer", "nav", "iframe", "form"].includes(
        node.tagName,
      )
    )
      continue
    if (node.tagName === "meta") {
      const attrs = Object.fromEntries(node.attrs.map((a) => [a.name, a.value]))
      if (
        ["og:image", "og:image:url", "twitter:image", "twitter:image:src", "og:image:secure_url"].includes(
          attrs.property || attrs.name || "",
        )
      ) {
        const url = safeUrl(attrs.content, page.url)
        if (covers.length < 4 && !decorative(url) && !covers.includes(url)) covers.push(url)
      }
    }
    const score = rank(node)
    if (score > best) {
      body = node
      best = score
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!)
  }
  if (!body) {
    covers.length = 0
    return
  }
  const content = rich(body.childNodes, page.url, input.enriched ? [] : input.media, covers[0])
  if (/^(请先登录|登录后可见|访问验证|验证码|access denied|sign in to continue)/i.test(content.text)) {
    covers.length = 0
    return
  }
  if (input.enriched && input.media.length && !content.media.length) return
  if (content.text.length < 40 && (!content.media.length || content.text.length < input.text.length)) return
  if (content.text.length < input.text.length * 0.7 && input.text.length > 100) return
  if (!content.media.length && content.text.length <= input.text.length) return
  const result = { ...input, ...content, enriched: true }
  if (content.cover === undefined) delete result.cover
  return result
}

// Check only public lead images, never internal or authenticated assets. Keep media indices consistent
// when a dead image is removed, including audio/video nested in the article.
export async function chooseCover(
  io: Transport,
  m: Material,
  alternates: string[] = [],
  preserveBody = false,
  outage?: Outage,
) {
  const check = io.checkImage
  if (!check) return m
  const images = m.media.filter((a) => a.kind === "image").map((a) => a.url)
  if (m.cover !== undefined && m.media[m.cover]?.kind === "image") images.unshift(m.media[m.cover]!.url)
  const choices = [...new Set([...images.slice(0, 2), ...alternates, ...images])].slice(0, 4)
  if (!choices.length) return m
  let interrupted = false
  const failed = new Set<string>()
  const excluded = new Set<string>()
  let selected = "",
    best = 0
  // Limit both fan-out and response size. Prefer an early body illustration for similar scores.
  const scores = await Promise.all(
    choices.map(async (url) => {
      try {
        return await check(url)
      } catch (e) {
        if (e instanceof ImageUnavailable) {
          interrupted = true
          return 0
        }
        if (!retryableOrigin(e)) return false
        // A stalled download isn't evidence that the image no longer exists.
        return check(url, 1).catch((err: unknown) => {
          if (err instanceof ImageUnavailable || retryableOrigin(err)) interrupted = true
          return 0
        })
      }
    }),
  )
  for (const [i, url] of choices.entries()) {
    const score = scores[i]
    if (score === false) failed.add(url)
    else if (!score) excluded.add(url)
    else {
      const quality = (score === true ? 100 : score) * (1 - i * 0.06)
      if (quality > best) {
        selected = url
        best = quality
      }
    }
  }
  if (outage && interrupted && !selected) outage.cover = true
  const media: Material["media"] = []
  const index = m.media.map((a) => {
    if (a.kind !== "image") return media.push(a) - 1
    if (failed.has(a.url)) return preserveBody ? media.push({ ...a, detailOnly: true }) - 1 : -1
    if (excluded.has(a.url) || !selected) return media.push({ ...a, detailOnly: true }) - 1
    return media.push({ kind: a.kind, url: a.url }) - 1
  })
  function remap(nodes: Content[]): Content[] {
    const result: Content[] = []
    for (const node of nodes) {
      if (typeof node === "string") result.push(node)
      else if (node.index !== undefined) {
        const id = index[node.index]
        if (id !== undefined && id >= 0) result.push({ ...node, index: id })
      } else result.push(node.nodes ? { ...node, nodes: remap(node.nodes) } : node)
    }
    return result
  }
  const result = { ...m, media, nodes: remap(m.nodes) }
  delete result.cover
  if (selected) {
    let i = media.findIndex((a) => a.kind === "image" && a.url === selected)
    if (i < 0 && media.length < 20) {
      i = media.push({ kind: "image", url: selected }) - 1
      result.nodes.unshift({ tag: "image", index: i, alt: "原文封面" })
    }
    if (i >= 0) result.cover = i
  }
  return result
}

export async function supplement(io: Transport, source: Source, m: Material, force = false, outage?: Outage) {
  if (!canRead(source, m) || (!force && m.enriched)) return m
  const covers: string[] = []
  let next = m
  if (io.article && (force || m.text.length < 1200 || !m.media.some((a) => a.kind === "image"))) {
    try {
      const load = io.article
      const page = await load(m.url).catch((err: unknown) => {
        if (retryableOrigin(err)) return load(m.url, 1)
        throw err
      })
      next = extract(page, m, covers) ?? m
    } catch (e) {
      if (outage && retryableOrigin(e)) outage.article = true
    }
  }
  if (force && next === m) return m
  const chosen = await chooseCover(io, next, covers, false, outage)
  if (force && m.media.some((a) => a.kind === "image") && !chosen.media.some((a) => a.kind === "image")) return m
  return chosen
}
