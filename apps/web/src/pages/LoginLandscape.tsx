import { memo } from 'react'

// 固定的山脊和林线。按分段控制点插值，避免输入时重绘或随机改变场景。
function ridge(heights: number[], roughness: number, seed: number) {
  const points: string[] = []
  for (let x = 0; x <= 900; x += 2) {
    const position = (x / 900) * (heights.length - 1)
    const i = Math.min(Math.floor(position), heights.length - 2)
    const t = x + seed * 149
    const offset = Math.sin(t / 13) * 5 + Math.sin(t / 5.3) * 2 + Math.sin(t / 2) + Math.cos(t * 4.7)
    const y = heights[i] + (heights[i + 1] - heights[i]) * (position - i) + roughness * offset
    points.push(x + ',' + y.toFixed(1))
  }
  return 'M' + points.join(' ') + 'V1100H0Z'
}

const peaks = [
  ridge([467, 425, 460, 412, 440, 405, 373, 399, 354, 391, 352, 374, 322, 378, 410, 372], 1.6, 1),
  ridge([376, 421, 402, 466, 477, 451, 490, 516, 492, 446, 466, 424, 406, 454, 389, 441], 1.1, 2),
  ridge([441, 465, 504, 516, 537, 568, 580, 553, 535, 512, 490, 471, 502, 458], 1.3, 3),
  ridge([504, 540, 593, 617, 622, 641, 597, 571, 579, 558, 542, 514], 0.8, 4),
  ridge([622, 665, 685, 701, 687, 672, 635, 624, 598, 615, 551], 0.6, 5),
]
function forest(reverse: boolean) {
  return Array.from({ length: 175 }, (_, i) => {
    const x = i * 4
    const y = 678 + x * 0.4 + 16 * Math.sin(x / 45) + 8 * Math.cos(i)
    const height = (1 - x / 790) * (60 + 30 * Math.sin(53 * i) + 25 * Math.cos(3.65 * i))
    return (
      <use
        key={i}
        href="#fir"
        transform={`translate(${reverse ? 900 - x : x} ${y + (reverse ? 75 : 0)}) scale(${height / 100})`}
      />
    )
  })
}

export const LoginLandscape = memo(function LoginLandscape() {
  return (
    <svg className="signin-art" viewBox="0 0 900 1100" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <defs>
        <linearGradient id="sky" x2="0" y2="1">
          <stop stopColor="var(--sky-top)" />
          <stop offset=".29" stopColor="var(--sky-middle)" />
          <stop offset=".47" stopColor="var(--horizon)" />
          <stop offset="1" stopColor="var(--forest)" />
        </linearGradient>
        <radialGradient id="halo">
          <stop stopColor="var(--sun)" stopOpacity=".86" />
          <stop offset="1" stopColor="var(--sun)" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="mist" x2="0" y2="1">
          <stop stopColor="var(--horizon)" stopOpacity="0" />
          <stop offset=".64" stopColor="var(--horizon)" stopOpacity=".86" />
          <stop offset="1" stopColor="var(--horizon)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id="lake" x2="0" y2="1">
          <stop stopColor="var(--horizon)" />
          <stop offset="1" stopColor="var(--forest)" />
        </linearGradient>
        <path
          id="fir"
          d="M0 -100l-6 26 3 -1 -8 19 5 -2 -9 20 6 -2 -11 22 6 -3 -9 19 21 -6v14h4V-8L21 -2 13 -22 18 -19 8 -42 14 -39 5 -60 10 -57 3 -77 5 -74Z"
        />
        <filter id="paper">
          <feTurbulence type="fractalNoise" baseFrequency=".65" numOctaves="3" stitchTiles="stitch" />
        </filter>
      </defs>
      <path fill="url(#sky)" d="M0 0H900V1100H0Z" />
      <circle cx="540" cy="336" r="330" fill="url(#halo)" />
      <circle cx="540" cy="336" r="78" fill="var(--sun)" />
      <g fill="var(--forest)">
        {[0, 1, 2, 3, 4].map((i) => (
          <path
            key={i}
            d="M0 0Q9 -2 14 4Q18 -4 32 -5Q19 -2 14 7Q7 1 0 0"
            transform={`translate(${240 + i * 32} ${268 - i * 15 + Math.cos(i * 3) * 10}) scale(${[0.52, 0.8, 1, 0.65, 0.45][i]})`}
          />
        ))}
      </g>
      {peaks.map((d, i) => (
        <g key={i}>
          <path d={d} fill="var(--forest)" opacity={0.17 + i * 0.13} />
          <rect y={335 + i * 62} width="900" height="190" fill="url(#mist)" opacity=".73" />
        </g>
      ))}
      <path fill="url(#lake)" d="M0 708H900V1090H0Z" />
      {Array.from({ length: 62 }, (_, i) => (
        <path
          key={i}
          d={`M${538 + Math.sin(i * 25) * 41 - i} ${708 + i * 2.5}h${12 + i * 2 * Math.cos(i)}`}
          stroke="var(--sun)"
          opacity=".6"
        />
      ))}
      <path
        fill="var(--forest)"
        opacity=".85"
        d="M900 612Q843 614 788 632T696 681Q650 700 581 711T492 734L426 739 407 745 354 753Q488 762 546 759T900 762Z"
      />
      <g fill="var(--forest)">
        <path d="M0 665L70 680 180 747 270 759 366 805 465 836 612 908 900 991V1100H0Z" />
        {forest(false)}
      </g>
      <g fill="var(--near-forest)">
        <path d="M900 741L789 767 710 820 657 825 530 880 440 918 293 973 0 1080V1100H900Z" />
        {forest(true)}
      </g>
      <path filter="url(#paper)" opacity=".105" d="M0 0H900V1100H0Z" />
    </svg>
  )
})
