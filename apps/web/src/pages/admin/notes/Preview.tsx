import { Plus } from 'lucide-react'
import { boardSeed, type ShapePreview, type TemplateId } from './templates'

function Drawing({ shapes }: { shapes: ShapePreview[] }) {
  const x = Math.min(...shapes.map((s) => s.x)),
    y = Math.min(...shapes.map((s) => s.y))
  const width = Math.max(...shapes.map((s) => s.x + s.width)) - x
  const height = Math.max(...shapes.map((s) => s.y + s.height)) - y
  const pad = Math.max(width, height, 8) / 12
  return (
    <svg className="size-full" viewBox={`${x - pad} ${y - pad} ${width + 2 * pad} ${height + 2 * pad}`}>
      {shapes.map(({ type, x, y, width: w, height: h, backgroundColor, strokeColor, points, angle }, i) => {
        if (type === 'frame')
          return (
            <rect
              key={i}
              x={x}
              y={y}
              width={w}
              height={h}
              rx={4}
              fill="none"
              className="stroke-muted-foreground/40"
              strokeWidth={pad / 32}
            />
          )
        const tip = points?.at(-1),
          prev = points?.at(-2)
        const fill = backgroundColor || 'none'
        return (
          <g
            key={i}
            transform={`translate(${x} ${y}) rotate(${((angle || 0) * 180) / Math.PI} ${w / 2} ${h / 2})`}
            fill={fill}
            stroke={strokeColor || 'currentColor'}
            strokeWidth={pad / 18}
          >
            {points ? (
              <>
                <polyline fill="none" strokeWidth={pad / 16} points={points.map((p) => p.join(',')).join(' ')} />
                {type === 'arrow' && tip && prev && (
                  <path
                    d="M -16 -9 L 0 0 L -16 9"
                    fill="none"
                    strokeWidth={pad / 16}
                    transform={`translate(${tip[0]} ${tip[1]}) rotate(${(Math.atan2(tip[1] - prev[1], tip[0] - prev[0]) * 180) / Math.PI})`}
                  />
                )}
              </>
            ) : type === 'text' ? (
              <rect y={h * 0.36} width={w} height={h * 0.28} fill={strokeColor} stroke="none" />
            ) : type === 'ellipse' ? (
              <ellipse cx={w / 2} cy={h / 2} rx={w / 2} ry={h / 2} />
            ) : type === 'diamond' ? (
              <polygon points={`0,${h / 2} ${w / 2},0 ${w},${h / 2} ${w / 2},${h}`} />
            ) : (
              <rect width={w} height={h} rx={Math.min(w, h) / 10} />
            )}
            {!points && 'label' in shapes[i] && (
              <rect
                x={w * 0.25}
                y={h / 2 - 3}
                width={w / 2}
                height={6}
                rx={3}
                className="fill-muted-foreground/60"
                stroke="none"
              />
            )}
          </g>
        )
      })}
    </svg>
  )
}

export function Preview({
  id,
  doc,
  excerpt,
  preview,
  large,
}: {
  id: TemplateId
  doc: boolean
  excerpt?: string
  preview?: ShapePreview[]
  large?: boolean
}) {
  const shapes = doc
    ? []
    : (preview ??
      boardSeed(id).map((s) => ({ ...s, x: s.x ?? 0, y: s.y ?? 0, width: s.width ?? 0, height: s.height ?? 0 })))
  const blank = excerpt === undefined ? id === 'blank-doc' : !excerpt
  const lines = excerpt
    ? (Array.from(excerpt)
        .slice(0, 88)
        .join('')
        .match(/.{1,18}/gu) ?? [])
    : []
  return (
    <div
      aria-hidden
      className={
        'flex shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-muted/70 ' +
        (large ? 'aspect-video w-full' : 'aspect-[8/5] w-20 sm:w-32')
      }
    >
      {doc ? (
        <svg viewBox="0 0 128 80" className="size-full">
          <rect x="27" y="8" width="74" height="86" rx="2" className="fill-background stroke-border" />
          <rect x="35" y="16" width="34" height="4" className="fill-foreground/20" />
          {blank ? (
            <Plus x={58} y={40} width={12} height={12} />
          ) : (
            (lines.length
              ? lines.map((s) => Array.from(s).length * 3)
              : ((
                  {
                    'meeting-notes': [55, 48, 24, 52, 40, 48],
                    'product-brief': [28, 56, 54, 22, 56, 56, 42],
                    'retro-summary': [53, 38, 24, 55, 20, 54],
                    'research-synthesis': [54, 52, 54, 35, 20, 55, 46],
                  } as Record<string, number[]>
                )[id] ?? [])
            ).map((w, i) => (
              <rect key={i} x={35} y={28 + i * 7} height={3} width={w} rx={1} className="fill-muted-foreground/30" />
            ))
          )}
        </svg>
      ) : shapes.some((s) => s.type !== 'frame') ? (
        <Drawing shapes={shapes} />
      ) : (
        <svg viewBox="0 0 128 80" className="size-full">
          {Array.from({ length: 60 }, (_, i) => (
            <circle key={i} cx={10 + (i % 10) * 12} cy={10 + Math.floor(i / 10) * 12} r={1} className="fill-border" />
          ))}
          <Plus x={58} y={34} width={12} height={12} />
        </svg>
      )}
    </div>
  )
}
