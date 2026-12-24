import { useEffect, useRef } from 'react'

type Point = { x: number; y: number }
type Ripple = Point & { start: number }
const lifetime = 1100

// 波峰从鼠标位置向外传播。波前、远处和衰减结束时的网格都保持原位。
export function rippleOffset(distance: number, age: number) {
  const behind = age * .32 - distance
  if (behind <= 0 || behind >= 145 || age >= lifetime) return 0
  const phase = behind / 145
  return 11 * Math.sin(phase * 2 * Math.PI) * (1 - phase) * (1 - age / lifetime) ** 2
}

// 横纵线共享交点，额外的采样点让波纹经过时曲线仍然平滑。
function createMesh(width: number, height: number) {
  const rows = Array.from({ length: Math.ceil((height + 192) / 8) + 1 }, (_, i) => {
    const y = i * 8 - 96
    return Array.from({ length: Math.ceil((width + 192) / 8) + 1 }, (_, j) => {
      const x = j * 8 - 96
      const u = x / width
      return {
        x: x + 60 * Math.cos(y / 122 + u * 1.7),
        y: y + 48 * Math.sin(u * 5.5 + y / 138) + 22 * Math.sin(u * 3 - y / 91),
      }
    })
  })
  const lines = rows.filter((_, i) => i % 3 === 0)
  const nodes = lines.flatMap((row, i) => row.filter((_, j) => j % 4 === 0 && (j / 4 + i * 7) % 13 === 0))
  for (let j = 0; j < rows[0].length; j += 4) lines.push(rows.map(row => row[j]))
  return { lines, nodes }
}

export function LoginMesh() {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const canvas = ref.current!
    const panel = canvas.parentElement!
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const interactive = matchMedia('(min-width: 64rem) and (prefers-reduced-motion: no-preference) and (forced-colors: none)')
    let waves: Ripple[] = []
    let mesh: ReturnType<typeof createMesh>
    let frame = 0

    function project(point: Point, now: number) {
      let { x, y } = point
      for (const wave of waves) {
        const dx = point.x - wave.x
        const dy = point.y - wave.y
        const distance = Math.sqrt(dx * dx + dy * dy)
        const offset = rippleOffset(distance, now - wave.start)
        x += offset * dx / (distance + 8)
        y += offset * dy / (distance + 8)
      }
      return { x, y }
    }

    const draw = (now: number) => {
      waves = waves.filter(wave => now - wave.start < lifetime)
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      ctx.beginPath()
      for (const line of mesh.lines) {
        for (const [i, point] of line.entries()) {
          const { x, y } = project(point, now)
          if (i === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
      }
      ctx.globalAlpha = .2
      ctx.stroke()
      ctx.globalAlpha = .45
      for (const node of mesh.nodes) {
        const { x, y } = project(node, now)
        ctx.beginPath()
        ctx.arc(x, y, 1.7, 0, Math.PI * 2)
        ctx.fill()
      }
      frame = waves.length ? requestAnimationFrame(draw) : 0
    }

    const reset = () => {
      cancelAnimationFrame(frame)
      frame = 0
      waves = []
      const { width, height } = canvas.getBoundingClientRect()
      if (!width || !height) return
      const scale = Math.max(1, Math.min(window.devicePixelRatio, 2))
      canvas.width = Math.round(width * scale)
      canvas.height = Math.round(height * scale)
      ctx.scale(scale, scale)
      const colors = getComputedStyle(canvas)
      const ink = ctx.createLinearGradient(0, 0, width, height)
      ink.addColorStop(0, colors.getPropertyValue('--banner-blue'))
      ink.addColorStop(1, colors.getPropertyValue('--banner-violet'))
      ctx.strokeStyle = ctx.fillStyle = ink
      ctx.lineWidth = .8
      mesh = createMesh(width, height)
      draw(performance.now())
    }

    const move = (event: PointerEvent) => {
      if (!mesh || !interactive.matches || event.pointerType !== 'mouse') return
      const start = performance.now()
      const last = waves.at(-1)
      if (last && start - last.start < 135) return
      const rect = canvas.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      if (last && Math.hypot(x - last.x, y - last.y) < 25) return
      waves.push({ x, y, start })
      if (!frame) frame = requestAnimationFrame(draw)
    }

    const observer = new ResizeObserver(reset)
    observer.observe(canvas)
    interactive.addEventListener('change', reset)
    panel.addEventListener('pointermove', move)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      interactive.removeEventListener('change', reset)
      panel.removeEventListener('pointermove', move)
    }
  }, [])

  return <canvas ref={ref} className="signin-mesh" aria-hidden />
}
