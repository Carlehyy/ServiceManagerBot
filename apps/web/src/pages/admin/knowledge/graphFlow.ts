export type GraphNode = { title: string; slug: string; type: string; count: number }
export type GraphData = {
  nodes: GraphNode[]
  edges: { source: string; target: string }[]
  total: number
  truncated: boolean
}

export function wikiType(type: string) {
  switch (type) {
    case 'index': return ['索引', 'orange'] as const
    case 'concept': return ['概念', 'orange'] as const
    case 'entity': return ['实体', 'teal'] as const
    case 'summary': return ['摘要', 'blue'] as const
    case 'synthesis': return ['综合', 'rose'] as const
    case 'comparison': return ['对比', 'amber'] as const
    default: return ['知识', 'slate'] as const
  }
}

// Seed by degree, relax linked pages toward each other, then separate nearby
// labels. The layout is deterministic and runs only when the graph slice changes.
export function graphLayout(data: GraphData, type: string, center: string, portrait = false, detail = 3, hideLoose = false) {
  const nodes = data.nodes.filter(n => !type || n.type === type)
    .sort((a, b) => Number(b.slug === center) - Number(a.slug === center) || b.count - a.count)
    .map((n, i) => {
      const radius = 100 * Math.sqrt(i)
      return { ...n, x: Math.cos(i * 2.4) * radius, y: Math.sin(i * 2.4) * radius, depth: 0, r: Math.max(5, Math.min(20, 4 + Math.sqrt(n.count) * 1.8)) }
    })
  const bySlug = new Map(nodes.map(n => [n.slug, n]))
  const edges = data.edges.flatMap(e => {
    const a = bySlug.get(e.source), b = bySlug.get(e.target)
    return a && b && a !== b ? [{ a, b }] : []
  })
  // Seed each connected branch in its own sector. A spiral alone places
  // siblings on opposite sides of the graph, drawing edges through titles.
  const adjacent = new Map(nodes.map(n => [n, new Set<typeof n>()]))
  for (const { a, b } of edges) { adjacent.get(a)!.add(b); adjacent.get(b)!.add(a) }
  // Local modularity gains split densely linked communities even when a
  // single citation bridges them. Keep tie breaking deterministic.
  const group = new Map(nodes.map((n, i) => [n, i]))
  const degree = nodes.map(n => adjacent.get(n)!.size)
  const sum = degree.reduce((a, b) => a + b, 0)
  for (let round = 0; round < 10 && sum; round++) {
    let changed = false
    for (const n of nodes) {
      const neighbors = adjacent.get(n)!
      const old = group.get(n)!
      const votes = new Map<number, number>([[old, 0]])
      degree[old]! -= neighbors.size
      for (const other of neighbors) {
        const id = group.get(other)!
        votes.set(id, (votes.get(id) ?? 0) + 1)
      }
      let best = old, gain = -Infinity
      for (const [id, weight] of votes) {
        const value = weight - neighbors.size * degree[id]! / sum
        if (value > gain) { best = id; gain = value }
      }
      changed ||= best !== old
      group.set(n, best)
      degree[best]! += neighbors.size
    }
    if (!changed) break
  }
  const seen = new Set<typeof nodes[number]>()
  const components: (typeof nodes)[] = []
  const roots = [...nodes].sort((a, b) => Number(b.slug === center) - Number(a.slug === center)
    || adjacent.get(b)!.size - adjacent.get(a)!.size)
  for (const root of roots) {
    if (seen.has(root)) continue
    seen.add(root)
    root.x = root.y = 0
    if (!adjacent.get(root)!.size) root.depth = 3
    const branches = [{ node: root, angle: Math.PI / 6, arc: Math.PI * 2 }]
    for (const { node, angle, arc } of branches) {
      const children = [...adjacent.get(node)!].filter(n => !seen.has(n) && group.get(n) === group.get(root))
        .sort((a, b) => adjacent.get(b)!.size - adjacent.get(a)!.size)
      const sector = arc / children.length
      children.forEach((child, i) => {
        seen.add(child)
        child.depth = node.depth + 1
        const direction = angle - arc / 2 + sector * (i + 0.5)
        child.x = node.x + 174 * Math.cos(direction)
        child.y = node.y + 132 * Math.sin(direction)
        branches.push({ node: child, angle: direction, arc: Math.min(Math.PI, sector * 1.3) })
      })
    }
    components.push(branches.map(b => b.node))
  }
  for (let step = 0; step < 30; step++) {
    for (const { a, b } of edges) {
      if (group.get(a) !== group.get(b)) continue
      const dx = b.x - a.x, dy = b.y - a.y
      const d = Math.sqrt(dx * dx + dy * dy) || 1
      const force = (d - 168) / d * 0.07 * (1 - step / 30)
      a.x += dx * force
      a.y += dy * force
      b.x -= dx * force
      b.y -= dy * force
    }
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]!
      for (let j = 0; j < i; j++) {
        const b = nodes[j]!
        if (group.get(a) !== group.get(b)) continue
        const dx = b.x - a.x, dy = b.y - a.y
        if (Math.abs(dx) > 160 || Math.abs(dy) > 100) continue
        const d = Math.sqrt(dx * dx + dy * dy * 2.56) || 1
        const force = Math.max(0, (160 - d) / d) * 0.48
        a.x -= dx * force
        a.y -= dy * force
        b.x += dx * force
        b.y += dy * force
      }
    }
  }
  // Pack disconnected groups into rows so an unrelated page never lands
  // in the middle of another group's links. Rotate the result on phones.
  if (components.length > 1) {
    const boxes = components.map(group => {
      const xs = group.map(n => n.x), ys = group.map(n => n.y)
      const left = Math.min(...xs), top = Math.min(...ys)
      return { group, left, top, w: Math.max(...xs) - left + 190, h: Math.max(...ys) - top + 150 }
    })
    const area = boxes.reduce((sum, box) => sum + box.w * box.h, 0)
    const limit = Math.max(boxes[0]!.w + boxes[1]!.w, Math.sqrt(area * 1.7))
    let x = 0, y = 0, height = 0
    for (const box of boxes) {
      if (x && x + box.w > limit) { x = 0; y += height; height = 0 }
      for (const n of box.group) { n.x += x - box.left; n.y += y - box.top }
      height = Math.max(height, box.h)
      x += box.w
    }
  }
  if (portrait) {
    for (const n of nodes) {
      const x = n.x
      n.x = n.y
      n.y = x
    }
  }
  const shown = nodes.filter(n => n.slug === center || (n.depth <= detail && (!hideLoose || adjacent.get(n)!.size)))
  const visible = new Set(shown)
  const links = edges.filter(e => visible.has(e.a) && visible.has(e.b))
  const clusters = components.map(c => c.filter(n => visible.has(n))).filter(c => c.length > 1)
  const xs = shown.map(n => n.x), ys = shown.map(n => n.y)
  const left = Math.min(0, ...xs), right = Math.max(0, ...xs), top = Math.min(0, ...ys), bottom = Math.max(0, ...ys)
  const width = Math.max(460, right - left + 180), height = Math.max(360, bottom - top + 142)
  return { nodes: shown, edges: links, clusters, width, height, x: (left + right) / 2, y: (top + bottom) / 2 }
}

/** Leave room for the arrowhead at the scaled target circle. */
export function edgeEnd(a: { x: number; y: number }, b: { x: number; y: number; r: number }, scale: number) {
  const dx = b.x - a.x, dy = b.y - a.y
  const gap = Math.min(1, (b.r + 2) * scale / (Math.hypot(dx, dy) || 1))
  return { x: b.x - dx * gap, y: b.y - dy * gap }
}

// Rebuild only the displayed geometry during a drag, preserving the initial
// viewport and sharing the same point between arrows, outlines and labels.
export function placeNodes(base: ReturnType<typeof graphLayout>, moved: Map<string, Point>) {
  const nodes = base.nodes.map(n => ({ ...n, ...moved.get(n.slug) }))
  const bySlug = new Map(nodes.map(n => [n.slug, n]))
  const edges = base.edges.map(e => ({ a: bySlug.get(e.a.slug)!, b: bySlug.get(e.b.slug)! }))
  const clusters = base.clusters.map(group => group.map(n => bySlug.get(n.slug)!))
  return { ...base, nodes, edges, clusters }
}
type Point = { x: number; y: number }
export function outline(nodes: Point[]) {
  const points = [...nodes].sort((a, b) => a.x - b.x || a.y - b.y)
  function half(input: Point[]) {
    const hull: Point[] = []
    for (const p of input) {
      while (hull.length > 1) {
        const a = hull.at(-2)!, b = hull.at(-1)!
        if ((b.x - a.x) * (p.y - a.y) > (p.x - a.x) * (b.y - a.y)) break
        hull.pop()
      }
      hull.push(p)
    }
    return hull.slice(0, -1)
  }
  return [...half(points), ...half(points.reverse())].map(p => p.x + ',' + p.y).join(' ')
}

// Place high-priority labels first. Try above the node before suppressing
// a collision. Hidden titles remain available via focus, hover and search.
export function labelPositions(nodes: (Point & GraphNode & { r: number })[], scale: number, limit: number, priority: Set<string>) {
  const placed: { x: number; y: number; half: number }[] = []
  const offsets = new Map<string, number>()
  const ordered = [...nodes].sort((a, b) => Number(priority.has(b.slug)) - Number(priority.has(a.slug)) || b.count - a.count)
  for (const n of ordered) {
    const x = n.x / scale
    const half = Math.min(n.title.length, limit) * 7.5 + 4
    for (const offset of [n.r + 21, -n.r - 10]) {
      const y = n.y / scale + offset - 5
      if (placed.some(p => Math.abs(y - p.y) < 20 && Math.abs(x - p.x) < half + p.half)) continue
      offsets.set(n.slug, offset)
      placed.push({ x, y, half })
      break
    }
  }
  return offsets
}

// Treat a reference as traversable in both directions. Only use the visible
// edges, so the path never reveals filtered or unavailable pages.
export function linkPath(edges: { a: { slug: string }; b: { slug: string } }[], start: string, end: string) {
  const links = new Map<string, string[]>()
  function add(from: string, to: string) {
    const list = links.get(from)
    if (list) list.push(to)
    else links.set(from, [to])
  }
  for (const { a, b } of edges) {
    add(a.slug, b.slug)
    add(b.slug, a.slug)
  }
  const queue = [start]
  const previous = new Map<string, string>([[start, '']])
  for (const slug of queue) {
    if (slug === end) {
      const result = []
      for (let step = slug; step; step = previous.get(step)!) result.push(step)
      return result.reverse()
    }
    for (const next of links.get(slug) ?? []) {
      if (previous.has(next)) continue
      previous.set(next, slug)
      queue.push(next)
    }
  }
  return []
}
