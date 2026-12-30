import type { CatPose } from '@/lib/assistantCat'

/** Keep the portrait recognizable at icon size. Props and limbs belong only to the full illustration. */
export function AssistantCat({ portrait = false, pose = 'idle', working = false, resting = false }: {
  portrait?: boolean; pose?: CatPose; working?: boolean; resting?: boolean
}) {
  const ink = 'var(--cat-ink)'
  const gold = 'var(--cat-gold)'
  const cream = 'var(--cat-cream)'
  const shade = 'var(--cat-shade)'
  const blush = 'var(--cat-blush)'
  const shown: CatPose = resting ? 'box' : working ? 'hunt' : pose
  const sleeping = shown === 'nap'
  const loafing = shown === 'loaf' || shown === 'stretch'
  const sprinting = shown === 'dash'
  const lying = sleeping || shown === 'knead'
  const wide = shown === 'stalk' || shown === 'hunt' || shown === 'box'
  const carrying = shown === 'gift' || shown === 'carry'
  const happy = shown === 'purr' || shown === 'knead' || shown === 'stretch' || shown === 'gift'
  // 吃东西和摸够了都睁着眼；闭眼只留给睡觉、洗脸和高兴的时候。
  const closed = loafing || sleeping || happy || shown === 'wash'
  const tailUp = shown === 'gift' || shown === 'greet'
  const sulking = shown === 'enough'
  return <svg aria-hidden="true" viewBox={portrait ? '2 -5 76 76' : '-4 -7 128 104'}
    className={portrait ? 'assistant-cat size-7' : 'assistant-cat size-full'}
    data-pose={shown} data-mood={resting ? 'rest' : working ? 'work' : 'idle'}
    stroke={ink} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill={gold}>
    {!portrait && <ellipse className="cat-shadow" cx="60" cy="85" rx="50" ry="4" stroke="none" fill="currentColor" opacity=".09" />}
    <g className="cat-actor">
      {!portrait && <>
        {sprinting && [38, 82].map(x => <g key={x} transform={`translate(${x} 63)`}>
          <path className="cat-stride" fill={shade} d="M-7 0L-6 17Q-11 24 1 23Q8 23 7 13L7 0Z" />
        </g>)}
        {tailUp ? <path className="cat-tail-up" fill="none" stroke={gold} strokeWidth="10" d="M90 72Q104 58 100 38Q99 26 108 24" />
          : loafing ? null : <g className="assistant-tail">
          <path d="M77 69Q99 68 96 50C92 32 114 31 115 46Q119 81 85 81Z" />
          <path fill={shade} stroke="none" d="M97 49C94 34 113 32 114 47Q107 43 97 49M97 54Q105 49 114 52L113 58Q106 55 96 60M94 65Q102 61 111 64L107 70Q101 67 91 70" />
        </g>}
        <g className="cat-torso">
          <path d="M27 63Q37 37 70 43Q94 44 98 65Q100 75 95 78Q96 85 87 85H77L74 81H41Z" />
          <path stroke="none" fill={shade} d="M75 46Q77 55 71 59L69 46M82 48Q84 56 78 62Q78 52 76 46M90 54Q92 61 86 65L86 50" />
          {sprinting ? [48, 83].map(x => <g key={x} transform={`translate(${x} 62)`}>
            <g className="cat-stride cat-near">
              <path d="M-7 0L-6 14Q-13 24 -2 24H2Q9 24 7 13L7 0" />
              <path fill={cream} stroke="none" d="M-6 16Q2 13 6 16Q8 23 1 23H-3Q-10 23 -6 16" />
            </g>
          </g>) : loafing ? (shown === 'loaf' && <path fill={cream} d="M22 85Q24 80 31 80Q37 80 38 85Z" />) : <>
            <path fill={cream} d="M25 57Q18 67 24 77Q20 85 31 85H36Q42 85 42 80Q48 82 57 79Q69 75 64 57" />
            {shown !== 'wash' && <>
              <path fill={gold} d="M64 65Q67 71 63 78Q63 86 56 86H50Q43 85 46 78L46 73" />
              <path fill={cream} stroke="none" d="M47 79Q54 75 62 79Q62 85 56 85H50Q45 85 47 79Z" />
              <path strokeWidth="1.35" fill="none" d="M51 85v-3m4 3v-2" />
            </>}
            <path fill={cream} stroke="none" d="M77 80Q83 76 94 79Q94 84 87 84H78Z" />
            <path strokeWidth="1.35" fill="none" d="M29 84v-3m4 3v-2M81 84v-2m4 2v-2" />
          </>}
        </g>
        {loafing && <path className="cat-wrap" d="M92 62Q110 70 108 80Q106 90 84 91L42 90Q36 90 37 84Q38 79 44 80L82 81Q94 81 92 62Z">
          <path fill={shade} stroke="none" d="M98 70Q102 74 100 80L94 80Q96 75 92 68ZM86 82Q90 85 86 89L80 89Q84 85 80 82Z" />
        </path>}
        <g className="cat-collar">
          <path fill={blush} d="M25 57Q46 64 62 54L59 63Q42 71 26 64Z" />
          <circle cx="40" cy="68" r="5" fill={gold} strokeWidth="1.5" />
          <path d="M40 72v-3m-1-1h2" strokeWidth="1.5" />
        </g>
        {shown === 'watch' && <path className="cat-bird" fill="none" d="M0 0q6-7 12 0q6-7 12 0" />}
        {sleeping ? <g fill="none" strokeWidth="3.5" className="cat-snooze" stroke="var(--accent-foreground)">
          <path d="M71 24h9l-9 10h9M88 6h14L88 20h14" />
        </g> : !sprinting && !happy && !loafing && !wide && !lying && !carrying && !sulking && <path fill={gold} stroke="none" d="M90 5C91 12 93 14 99 15Q91 16 90 25Q89 16 81 15Q89 14 90 5M106 17Q107 22 112 23Q107 24 106 30Q105 24 100 23Q105 22 106 17" />}
      </>}
      <g className="cat-head">
        <path d="M10 31Q8 15 14 5Q17 1 31 13Q40 11 50 13Q63 2 67 6Q72 13 70 31C82 52 64 62 40 62S-1 51 10 31Z" />
        <path fill={blush} stroke="none" d="M14 25Q13 16 16 10Q20 11 25 17Q18 20 14 25M55 17Q60 11 65 11Q67 16 66 25Q62 19 55 17" />
        <path fill={shade} stroke="none" d="M35 13Q40 12 44 13Q42 24 40 24Q37 23 35 13M26 17L31 14Q36 26 33 25ZM48 14L53 16Q47 27 46 25ZM9 35L17 38L8 40M71 35L64 38L72 40" />
        <path fill={cream} stroke="none" d="M8 43Q14 39 26 43Q32 45 36 41Q40 37 44 41Q49 45 54 43Q65 39 73 43Q71 61 40 61Q12 61 8 43" />
        <g fill={blush} opacity=".7" stroke="none">
          <ellipse cx="19" cy="45" rx="5" ry="2.7" /><ellipse cx="61" cy="45" rx="5" ry="2.7" />
        </g>
        <g className={closed ? undefined : 'cat-eyes'}>
          {[26, 54].map(x => <g key={x} transform={`translate(${x} 36)`}>
            {closed ? <path d={sleeping || loafing ? 'M-6 0Q0 5 6 0' : 'M-6 1Q0 -6 6 1'} strokeWidth="2.6" fill="none" /> : <g className="cat-pupil">
              <ellipse rx={wide ? 6.8 : 6.1} ry={wide ? 7.9 : 7.3} fill="var(--cat-iris)" />
              <ellipse cy="-1" rx={wide ? 6 : 4.9} ry={wide ? 7 : 6.1} fill={ink} stroke="none" />
              <circle cx="-1.8" cy="-3" r={wide ? 1.7 : 2} fill={cream} stroke="none" />
              <circle cx="2.8" cy="1.6" r=".9" fill={cream} stroke="none" />
            </g>}
          </g>)}
        </g>
        {(shown === 'wash' || shown === 'snack') && <path className="cat-lick" fill={blush} strokeWidth="1.4" d="M36 47Q35 56 40 56Q45 56 44 47Z" />}
        {shown === 'stretch' && <path className="cat-yawn" fill={blush} stroke="none" d="M33 47Q40 64 47 47Q40 52 33 47Z" />}
        <path strokeWidth="1.55" d="M40 43V46Q37 50 34 46M40 46Q43 50 46 46" fill="none" />
        <path fill={blush} strokeWidth="1.25" d="M37 42Q40 40 43 42Q40 47 37 42Z" />
        <path strokeWidth="1.4" d="M13 45L3 43M14 49L4 51M67 45L77 43M66 49L76 51" />
      </g>
      {sleeping && <g fill={cream}>
        <path d="M12 85Q14 72 35 78Q43 78 43 85ZM43 85Q42 76 54 77Q68 77 69 85Z" />
        <path d="M20 85v-3m5 3v-4m26 4v-3m5 3v-3" strokeWidth="1.4" />
      </g>}
      {shown === 'knead' && <g fill={cream}>
        <path className="cat-knead" d="M12 85Q14 72 35 78Q43 78 43 85Z" />
        <path className="cat-knead cat-near" d="M43 85Q42 76 54 77Q68 77 69 85Z" />
        <path d="M20 85v-3m5 3v-4m26 4v-3m5 3v-3" strokeWidth="1.4" />
      </g>}
    </g>
    {shown === 'snack' && <g>
      <ellipse cx="36" cy="72" rx="24" ry="6" fill={cream} />
      <g fill={shade} strokeWidth="1.3">
        {[21, 28, 35, 42, 49].map((x, i) => <circle key={x} cx={x} cy={71 - i % 2 * 3} r="4" />)}
      </g>
      <path fill={blush} d="M12 72Q34 78 60 72L65 85Q38 91 7 85Z" />
      <path fill={cream} stroke="none" d="M28 81Q33 75 41 81Q33 87 28 81M40 81L45 77V85Z" />
    </g>}
    {carrying && <g className="cat-gift">
      <g transform="rotate(58 40 51) translate(40 51) scale(1.2) translate(-40 -51)">
        <path fill={blush} d="M31 51Q38 45 46 51L54 46V56L46 51Q38 57 31 51Z" />
        <path fill={cream} stroke="none" d="M35 51Q38 49 41 51Q38 53 35 51Z" />
        <circle cx="34.5" cy="50" r="1.1" fill={ink} stroke="none" />
      </g>
      <path strokeWidth="1.55" d="M40 43V46Q37 50 34 46M40 46Q43 50 46 46" fill="none" />
    </g>}
    {shown === 'purr' && !portrait && <g className="cat-purr" fill="none" stroke={blush} strokeWidth="2.2">
      <path d="M88 32q6-6 0-12" /><path d="M96 35q9-9 0-18" /><path d="M104 38q12-12 0-24" />
    </g>}
    {shown === 'box' && <g className="cat-box">
      {portrait ? <>
        <path fill={shade} d="M-6 58h92v14H-6z" />
        <path fill={cream} stroke="none" d="M-6 58h92v3H-6z" />
      </> : <>
        <path fill={gold} d="M14 52L2 42 26 46Z" />
        <path fill={gold} d="M106 52l14-10-26 4Z" />
        <path fill={shade} d="M14 52h92v33H14z" />
        <path fill={cream} stroke="none" d="M14 52h92v3H14z" />
        <path fill={cream} stroke="none" d="M50 62h20v10H50z" />
      </>}
    </g>}
  </svg>
}
