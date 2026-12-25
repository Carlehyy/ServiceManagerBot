import { useEffect, useRef } from 'react'

// 同一片弧面上的光丝从内缘连续过渡到外缘。四片共用几何轮廓，按合光的色序旋转。
function strand(t: number) {
  return `M${14 + 20*t} ${-39 - 84*t}
    C${-6 + 72*t} ${-190 - 102*t} ${-50 + 372*t} ${-396 + 111*t} ${154 + 144*t} ${-321 + 162*t}
    C${344 - 30*t} ${-250 + 197*t} ${383 - 243*t} ${-48 - 92*t} ${234 - 184*t} ${-27 - t}
    Q${109 - 70*t} ${-5 + 36*t} ${14 + 20*t} ${-39 - 84*t}Z`
}

const strands = Array.from({ length: 45 }, (_, i) => strand((1 - Math.cos(Math.PI * i / 44)) / 2))
const colors = ['cyan', 'lilac', 'blue', 'ice']

export function HomeLight({ paused }: { paused: boolean }) {
  const ref = useRef<SVGSVGElement>(null)
  useEffect(() => {
    const svg = ref.current!
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let visible = false
    const sync = () => {
      if (paused || document.hidden || !visible || reduced.matches) svg.pauseAnimations()
      else svg.unpauseAnimations()
    }
    sync()
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; sync() })
    observer.observe(svg)
    document.addEventListener('visibilitychange', sync)
    reduced.addEventListener('change', sync)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', sync)
      reduced.removeEventListener('change', sync)
    }
  }, [paused])

  return <svg ref={ref} className="home-light" viewBox="-430 -430 860 860" fill="none" aria-hidden>
    <defs>
      <radialGradient id="light-center">
        <stop stopColor="var(--mark-ice)" />
        <stop offset=".14" stopColor="var(--mark-cyan)" stopOpacity=".74" />
        <stop offset="1" stopColor="var(--banner-blue)" stopOpacity="0" />
      </radialGradient>
      {colors.map((tone, i) => <linearGradient key={tone} id={`light-${tone}`} gradientUnits="userSpaceOnUse" x1="0" y1="-20" x2="218" y2="-302">
        <stop stopColor="var(--mark-ice)" />
        <stop offset=".23" stopColor={`var(--mark-${tone})`} />
        <stop offset=".56" stopColor={i % 2 ? 'var(--banner-violet)' : 'var(--banner-blue)'} stopOpacity=".32" />
        <stop offset=".85" stopColor={`var(--mark-${tone})`} />
        <stop offset="1" stopColor="var(--mark-ice)" />
      </linearGradient>)}
      <g id="light-petal">
        <path d={strands[0]} fill="currentColor" fillOpacity=".08" strokeWidth="1.5" />
        <g strokeWidth=".95" strokeOpacity=".82">
          {strands.map((d, i) => <path key={i} d={d} />)}
        </g>
        <path d={strands[4]} pathLength="100" stroke="var(--mark-ice)" strokeWidth="2" strokeDasharray="8 92">
          <animate attributeName="stroke-dashoffset" from="0" to="-100" dur="6s" repeatCount="indefinite" />
        </path>
      </g>
    </defs>
    <g>
      <animateTransform attributeName="transform" type="rotate" from="-12" to="348" dur="72s" repeatCount="indefinite" />
      {colors.map((tone, i) => <g key={tone} transform={`rotate(${90*i})`} color={`var(--mark-${tone})`}>
        <g>
          <animateTransform attributeName="transform" type="rotate" values="-6;7;-6" keyTimes="0;.5;1"
            calcMode="spline" keySplines=".45 0 .55 1;.45 0 .55 1" dur="9s" repeatCount="indefinite" />
          <use href="#light-petal" stroke={`url(#light-${tone})`} />
        </g>
      </g>)}
    </g>
    <circle r="113" fill="url(#light-center)" />
    <path fill="var(--mark-ice)" d="M0 -45 Q4 -4 45 0 Q4 4 0 45 Q-4 4 -45 0 Q-4 -4 0 -45Z">
      <animateTransform attributeName="transform" type="scale" values=".6;1;.6" dur="4.5s" repeatCount="indefinite" />
    </path>
  </svg>
}
