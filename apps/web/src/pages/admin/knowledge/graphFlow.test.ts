import { expect, it } from 'vitest'
import { linkPath, graphLayout, edgeEnd, labelPositions, placeNodes } from './graphFlow'

it('图谱筛选保留孤立页面，隐藏不在当前视图的端点，连线跟随节点位置', () => {
  const data = {
    total: 3, truncated: false,
    nodes: ['a', 'b', 'c'].map((slug, i) => ({ title: '同名', slug, type: i ? 'entity' : 'summary', count: 1 })),
    edges: [{ source: 'a', target: 'b' }, { source: 'b', target: 'c' }],
  }
  const layout = graphLayout(data, 'entity', 'c')
  expect(layout.edges).toHaveLength(1)
  expect(layout.edges[0]?.b).toBe(layout.nodes.find(n => n.slug === 'c'))
  expect(graphLayout(data, 'summary', '').nodes.map(n => n.slug)).toEqual(['a'])
  expect(graphLayout(data, 'summary', '').edges).toEqual([])
  for (const n of layout.nodes) {
    expect(Math.abs(n.x - layout.x)).toBeLessThan(layout.width / 2)
    expect(Math.abs(n.y - layout.y)).toBeLessThan(layout.height / 2)
  }
})

it('箭头沿有向边指向目标圆的外缘，重叠节点不产生无效坐标', () => {
  const a = { x: 0, y: 0 }, b = { x: 30, y: 40, r: 8 }
  expect(edgeEnd(a, b, 1)).toEqual({ x: 24, y: 32 })
  expect(edgeEnd(b, b, 1)).toEqual({ x: 30, y: 40 })
})

it('互不相连的两组页面在宽屏左右分区、窄屏上下分区，孤点也可访问', () => {
  const data = {
    total: 7, truncated: false,
    nodes: Array.from('abcdefg', slug => ({ slug, title: slug, type: 'entity', count: 1 })),
    edges: ['ab', 'ac', 'de', 'df'].map(pair => ({ source: pair[0]!, target: pair[1]! })),
  }
  for (const portrait of [true, false]) {
    const { nodes } = graphLayout(data, '', '', portrait)
    expect(nodes).toHaveLength(7)
    const axis = nodes.map(n => portrait ? n.y : n.x)
    expect(Math.min(...axis.slice(3, 6)) - Math.max(...axis.slice(0, 3))).toBeGreaterThan(130)
  }
})

it('概览保留各组中心，层级逐步展开，全图可单独隐藏孤点', () => {
  const data = {
    total: 6, truncated: false,
    nodes: Array.from('abcdef', slug => ({ slug, title: slug, type: 'entity', count: slug === 'b' ? 3 : 1 })),
    edges: ['ab', 'bc', 'bd', 'de'].map(pair => ({ source: pair[0]!, target: pair[1]! })),
  }
  const all = graphLayout(data, '', '')
  const small = graphLayout(data, '', '', false, 0)
  expect(small.nodes.map(n => n.slug)).toContain('b')
  expect(small.nodes.length).toBeLessThan(all.nodes.length)
  expect(graphLayout(data, '', '', false, 3, true).nodes.map(n => n.slug)).not.toContain('f')
  expect(all.nodes).toHaveLength(6)
  expect(small.edges.every(e => small.nodes.includes(e.a) && small.nodes.includes(e.b))).toBe(true)
})

it('拖动后边线共用新坐标，紧邻节点的标签错开，选中项优先', () => {
  const data = {
    total: 3, truncated: false,
    nodes: ['a', 'b', 'c'].map(slug => ({ title: '交接清单', slug, type: 'concept', count: 2 })),
    edges: [{ source: 'a', target: 'b' }],
  }
  const graph = graphLayout(data, '', '')
  const moved = placeNodes(graph, new Map(['a', 'b', 'c'].map(slug => [slug, { x: 40, y: 20 }])))
  expect(moved.edges[0]!.a.x).toBe(40)
  expect(moved.edges[0]!.a).toBe(moved.nodes[0])
  const labels = labelPositions(moved.nodes, 1, 8, new Set(['c']))
  expect(labels.has('c')).toBe(true)
  expect(new Set(labels.values()).size).toBe(labels.size)
  expect(labels.size).toBeLessThan(3)
})

it('查找可见节点间最短链接路径，支持反向引用、环、无路径及筛选后的端点', () => {
  const a = { slug: 'a' }, b = { slug: 'b' }, c = { slug: 'c' }, d = { slug: 'd' }
  const edges = [{ a, b }, { a: c, b }, { a: c, b: d }, { a: d, b }]
  expect(linkPath(edges, 'a', 'c')).toEqual(['a', 'b', 'c'])
  expect(linkPath(edges, 'b', 'a')).toEqual(['b', 'a'])
  expect(linkPath(edges.slice(1), 'a', 'd')).toEqual([])
  expect(linkPath(edges, 'c', 'unavailable')).toEqual([])
})
