export type CatPose = 'idle' | 'love' | 'wash' | 'snack' | 'nap' | 'dash'

/** Keep the portrait recognizable at icon size. Props and limbs belong only to the full illustration. */
export function AssistantCat({ portrait = false, pose = 'idle', working = false, resting = false }: {
  portrait?: boolean; pose?: CatPose; working?: boolean; resting?: boolean
}) {
  const ink = 'var(--cat-ink)'
  const gold = 'var(--cat-gold)'
  const cream = 'var(--cat-cream)'
  const shade = 'var(--cat-shade)'
  const blush = 'var(--cat-blush)'
  const sleeping = pose === 'nap'
  const sprinting = pose === 'dash'
  const closed = resting || sleeping || pose === 'wash' || pose === 'love' || pose === 'snack'
  return <svg aria-hidden="true" viewBox={portrait ? '2 -5 76 76' : '-4 -7 128 104'}
    className={portrait ? 'assistant-cat size-7' : 'assistant-cat size-full'}
    data-pose={pose} data-mood={resting ? 'rest' : working ? 'work' : 'idle'}
    stroke={ink} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill={gold}>
    {!portrait && <ellipse className="cat-shadow" cx="60" cy="85" rx="50" ry="4" stroke="none" fill="currentColor" opacity=".09" />}
    <g className="cat-actor">
      {!portrait && <>
        {sprinting && [38, 82].map(x => <g key={x} transform={`translate(${x} 63)`}>
          <path className="cat-stride" fill={shade} d="M-7 0L-6 17Q-11 24 1 23Q8 23 7 13L7 0Z" />
        </g>)}
        <g className="assistant-tail">
          <path d="M77 69Q99 68 96 50C92 32 114 31 115 46Q119 81 85 81Z" />
          <path fill={shade} stroke="none" d="M97 49C94 34 113 32 114 47Q107 43 97 49M97 54Q105 49 114 52L113 58Q106 55 96 60M94 65Q102 61 111 64L107 70Q101 67 91 70" />
        </g>
        <g className="cat-torso">
          <path d="M27 63Q37 37 70 43Q94 44 98 65Q100 75 95 78Q96 85 87 85H77L74 81H41Z" />
          <path stroke="none" fill={shade} d="M75 46Q77 55 71 59L69 46M82 48Q84 56 78 62Q78 52 76 46M90 54Q92 61 86 65L86 50" />
          {sprinting ? [48, 83].map(x => <g key={x} transform={`translate(${x} 62)`}>
            <g className="cat-stride cat-near">
              <path d="M-7 0L-6 14Q-13 24 -2 24H2Q9 24 7 13L7 0" />
              <path fill={cream} stroke="none" d="M-6 16Q2 13 6 16Q8 23 1 23H-3Q-10 23 -6 16" />
            </g>
          </g>) : <>
            <path fill={cream} d="M25 57Q18 67 24 77Q20 85 31 85H36Q42 85 42 80Q48 82 57 79Q69 75 64 57" />
            {pose !== 'wash' && <>
              <path fill={gold} d="M64 65Q67 71 63 78Q63 86 56 86H50Q43 85 46 78L46 73" />
              <path fill={cream} stroke="none" d="M47 79Q54 75 62 79Q62 85 56 85H50Q45 85 47 79" />
              <path strokeWidth="1.35" fill="none" d="M51 85v-3m4 3v-2" />
            </>}
            <path fill={cream} stroke="none" d="M77 80Q83 76 94 79Q94 84 87 84H78Z" />
            <path strokeWidth="1.35" fill="none" d="M29 84v-3m4 3v-2M81 84v-2m4 2v-2" />
          </>}
        </g>
        <path fill={blush} d="M25 57Q46 64 62 54L59 63Q42 71 26 64Z" />
        <circle cx="40" cy="68" r="5" fill={gold} strokeWidth="1.5" />
        <path d="M40 72v-3m-1-1h2" strokeWidth="1.5" />
        {pose === 'love' ? <path className="cat-heart" fill={blush} d="M94 33C71 20 81 6 94 16C104 5 119 17 94 33Z" />
          : sleeping ? <g fill="none" strokeWidth="3.5" className="cat-snooze" stroke="var(--accent-foreground)">
            <path d="M71 24h9l-9 10h9M88 6h14L88 20h14" />
          </g> : !sprinting && <path fill={gold} stroke="none" d="M90 5C91 12 93 14 99 15Q91 16 90 25Q89 16 81 15Q89 14 90 5M106 17Q107 22 112 23Q107 24 106 30Q105 24 100 23Q105 22 106 17" />}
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
            {closed ? <path d={sleeping || resting ? 'M-6 0Q0 5 6 0' : 'M-6 1Q0 -6 6 1'} strokeWidth="2.6" fill="none" /> : <>
              <ellipse rx="6.1" ry="7.3" fill="var(--cat-iris)" />
              <ellipse cy="-1" rx="4.9" ry="6.1" fill={ink} stroke="none" />
              <circle cx="-1.8" cy="-3" r="2" fill={cream} stroke="none" />
              <circle cx="2.8" cy="1.6" r=".9" fill={cream} stroke="none" />
            </>}
          </g>)}
        </g>
        {(pose === 'wash' || pose === 'snack') && <path className="cat-lick" fill={blush} strokeWidth="1.4" d="M36 47Q35 56 40 56Q45 56 44 47Z" />}
        <path strokeWidth="1.55" d="M40 43V46Q37 50 34 46M40 46Q43 50 46 46" fill="none" />
        <path fill={blush} strokeWidth="1.25" d="M37 42Q40 40 43 42Q40 47 37 42" />
        <path strokeWidth="1.4" d="M13 45L3 43M14 49L4 51M67 45L77 43M66 49L76 51" />
      </g>
      {pose === 'wash' && <g className="cat-wash">
        <path d="M62 73Q66 65 49 54Q38 51 38 61Q38 65 45 68L50 75" />
        <path fill={cream} d="M49 67Q57 64 55 56Q46 43 37 52Q31 61 49 67Z" />
        <path d="M37 57l4 2m0-8 3 4" strokeWidth="1.4" />
      </g>}
      {sleeping && <g fill={cream}>
        <path d="M12 85Q14 72 35 78Q43 78 43 85ZM43 85Q42 76 54 77Q68 77 69 85Z" />
        <path d="M20 85v-3m5 3v-4m26 4v-3m5 3v-3" strokeWidth="1.4" />
      </g>}
    </g>
    {pose === 'snack' && <g>
      <ellipse cx="36" cy="72" rx="24" ry="6" fill={cream} />
      <g fill={shade} strokeWidth="1.3">
        {[21, 28, 35, 42, 49].map((x, i) => <circle key={x} cx={x} cy={71 - i % 2 * 3} r="4" />)}
      </g>
      <path fill={blush} d="M12 72Q34 78 60 72L65 85Q38 91 7 85Z" />
      <path fill={cream} stroke="none" d="M28 81Q33 75 41 81Q33 87 28 81M40 81L45 77V85Z" />
    </g>}
  </svg>
}
