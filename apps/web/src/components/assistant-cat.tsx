import type { CatPose } from '@/lib/assistantCat'

const ink = 'var(--cat-ink)'
const gold = 'var(--cat-gold)'
const cream = 'var(--cat-cream)'
const shade = 'var(--cat-shade)'
const blush = 'var(--cat-blush)'

function Tail({ pose }: { pose: CatPose }) {
  if (pose === 'loaf' || pose === 'nap') return <g className="cat-wrap">
    <path d="M92 58C112 60 118 79 105 86Q98 91 83 90L51 89C40 89 41 77 51 77L83 78Q98 78 92 58" />
    <path fill={shade} stroke="none" d="M99 62Q103 67 100 72L94 70L93 59ZM110 74Q111 77 108 81L100 78Q103 76 102 72ZM96 78Q100 82 99 87L92 89Q94 83 90 79ZM80 79Q84 84 81 89H74Q78 84 73 79Z" />
    <path fill={cream} stroke="none" d="M58 78Q54 83 58 88H51C42 88 43 78 51 78Z" />
  </g>
  if (pose === 'stalk') return <g className="cat-tail-low">
    <path d="M87 70Q105 78 109 61C111 50 124 52 121 66Q117 88 87 82Z" />
    <path fill={shade} stroke="none" d="M109 64C111 50 123 53 120 65Q115 61 109 64M106 70Q111 66 119 69L116 74Q111 71 103 73ZM97 74Q104 74 108 80L103 82Q100 77 94 77Z" />
  </g>
  if (pose === 'gift' || pose === 'greet' || pose === 'stretch') return <g className="cat-tail-up">
    <path d="M84 67C105 61 87 32 101 19C114 7 125 24 116 29Q113 31 108 28C103 41 118 74 90 81Z" />
    <path fill={shade} stroke="none" d="M112 16Q107 19 109 27Q114 31 117 26Q120 20 112 16M97 29Q101 26 107 30L106 36Q101 33 96 36ZM96 43Q103 39 107 43L108 50Q102 47 96 51ZM95 58Q102 54 108 58L106 65Q101 61 93 64Z" />
  </g>
  return <g className="assistant-tail">
    <path d="M77 69Q99 68 96 50C92 32 114 31 115 46Q119 81 85 81Z" />
    <path fill={shade} stroke="none" d="M97 49C94 34 113 32 114 47Q107 43 97 49M97 54Q105 49 114 52L113 58Q106 55 96 60M94 65Q102 61 111 64L107 70Q101 67 91 70" />
  </g>
}

/** Short, rounded paws rest just in front of the chin. */
function Paws({ kneading }: { kneading: boolean }) {
  return <>
    <g className={kneading ? 'cat-mitten cat-knead' : 'cat-mitten'} fill={cream}>
      <path d="M36 80C34 73 22 71 16 76Q9 86 20 86H30Q37 86 36 80Z" />
      <path d="M19 86q-1-2 1-4m5 4v-3" strokeWidth="1.4" fill="none" />
    </g>
    <g className={kneading ? 'cat-mitten cat-knead cat-near' : 'cat-mitten cat-near'} fill={cream}>
      <path d="M64 79Q65 87 57 87H46C35 87 41 74 51 74Q62 74 64 79Z" />
      <path d="M46 87q-1-2 1-4m5 4v-3" strokeWidth="1.4" fill="none" />
    </g>
  </>
}

function Collar() {
  return <g className="cat-collar">
    <path fill={blush} d="M25 57Q46 64 62 54L59 63Q42 71 26 64Z" />
    <circle cx="40" cy="68" r="5" fill={gold} strokeWidth="1.5" />
    <path d="M40 72v-3m-1-1h2" strokeWidth="1.5" />
  </g>
}

/** The tail follows the raised rump. The chin and front paws stay planted outside this group. */
function Pounce() {
  return <g className="cat-hips">
    <g className="cat-pounce-tail">
      <path d="M77 41C96 35 99 24 86 19C75 15 82 1 93 6C118 17 109 47 87 56Z" />
      <path fill={shade} stroke="none" d="M86 18C77 14 83 3 92 7Q86 11 89 19ZM98 11Q102 14 104 19Q100 18 94 23Q93 20 91 20Q93 14 98 11ZM106 26Q107 30 105 34Q100 30 94 31L95 26Q100 23 106 26ZM103 40L98 47Q95 40 89 38L92 35Q98 35 103 40Z" />
    </g>
    <path d="M26 67Q44 59 56 42C70 22 95 26 102 48Q108 65 98 78Q94 85 84 85H39Q22 85 26 67Z" />
    <path fill={shade} stroke="none" d="M63 36Q66 33 70 32Q75 40 71 49Q70 41 63 36M76 31Q80 30 84 32Q89 40 82 47Q82 37 76 31M91 35L98 43Q99 48 94 53Q95 44 91 35" />
    <path fill={cream} stroke="none" d="M28 71Q48 60 64 74Q71 80 86 79L94 81Q90 84 83 84H39Q28 83 28 71" />
    <path fill="none" strokeWidth="1.7" d="M91 57C79 56 72 71 81 78Q86 77 90 79" />
  </g>
}

/** A continuous curve from shoulder to rump, with the folded thigh inside the outline. */
function Crouch({ pose }: { pose: 'stretch' | 'stalk' | 'knead' }) {
  return <>
    <Tail pose={pose} />
    <g className="cat-hips">
      <path d="M21 65C33 54 49 50 64 46C84 40 102 51 103 68C104 80 94 85 80 85H39Q15 85 21 65Z" />
      <path fill={shade} stroke="none" d="M65 47L72 46Q74 56 70 60Q70 52 65 47M77 46L84 47Q86 54 82 58Q82 51 77 46M90 50L96 55Q97 61 94 63Q94 55 90 50" />
      <path fill={cream} stroke="none" d="M22 66Q46 62 54 70Q60 80 77 84H39Q16 84 22 66" />
      <path fill={cream} stroke="none" d="M70 84Q73 77 84 79L94 82Q87 85 70 84" />
      <path d="M89 60C78 60 73 71 80 78Q85 77 89 79" fill="none" strokeWidth="1.7" />
    </g>
    {pose === 'stretch' && <g className="cat-forelegs">
      <g className="cat-mitten">
        <path d="M36 62Q29 73 15 72C1 71 -1 85 10 85H29Q41 84 46 73" />
        <path fill={cream} stroke="none" d="M17 73Q22 77 20 84H10C1 84 2 72 17 73" />
        <path d="M8 84q-1-2 1-4m4 4q0-2 1-3" strokeWidth="1.4" fill="none" />
      </g>
      <g className="cat-mitten">
        <path d="M65 66Q59 88 39 88H28C17 88 19 75 31 75Q43 76 49 69" />
        <path fill={cream} stroke="none" d="M35 76Q40 81 38 87H28C19 87 20 75 35 76" />
        <path d="M26 87q-1-2 1-4m4 4q0-2 1-3" strokeWidth="1.4" fill="none" />
      </g>
    </g>}
  </>
}

/** Opposite front and back feet lift together. Pivot each leg at its own shoulder or hip. */
function Step({ x, far, alternate }: { x: number; far?: boolean; alternate?: boolean }) {
  return <g transform={`translate(${x} 58)`} fill={far ? shade : gold}>
    <g className={alternate ? 'cat-step cat-alternate' : 'cat-step'}>
      <path d="M-7 0Q-9 8 -6 16C-15 21 -12 28 -5 28H2Q9 28 8 16Q10 5 6 0" />
      <path fill={cream} stroke="none" d="M-6 17Q2 16 7 21Q7 27 2 27H-5Q-15 26 -6 17" />
      <path strokeWidth="1.35" d="M-5 27v-3m4 3v-2" />
    </g>
  </g>
}

function Walking({ pose }: { pose: 'gift' | 'carry' }) {
  return <>
    <Tail pose={pose} />
    <Step x={31} far />
    <Step x={73} far alternate />
    <path d="M24 57Q26 38 63 38Q98 38 98 60Q98 70 76 71Q56 75 38 71Q26 68 24 57Z" />
    <path fill={shade} stroke="none" d="M68 39L75 40Q74 50 70 51ZM79 41L86 43Q85 51 80 54ZM90 46L95 52Q95 56 91 59Z" />
    <path fill={cream} stroke="none" d="M25 58Q36 64 53 57L55 71H40Q29 71 25 58" />
    <Step x={90} />
    <Step x={52} alternate />
    <Collar />
  </>
}

function Body({ pose }: { pose: CatPose }) {
  if (pose === 'hunt') return <Pounce />
  if (pose === 'stretch' || pose === 'stalk' || pose === 'knead') return <Crouch pose={pose} />
  if (pose === 'gift' || pose === 'carry') return <Walking pose={pose} />
  if (pose === 'loaf' || pose === 'nap') return <>
    <g className="cat-torso">
      <path d="M18 64C19 44 46 42 69 43C92 44 105 58 103 72Q101 85 81 85H40Q17 86 18 64Z" />
      <path fill={shade} stroke="none" d="M69 44L76 45Q80 51 76 59Q75 50 69 44M81 46L88 50Q91 57 87 62Q87 53 81 46M94 55L99 61Q101 66 98 69Z" />
      <path fill={cream} stroke="none" d="M20 65Q41 57 63 65Q59 83 40 84Q20 83 20 65" />
    </g>
    <Tail pose={pose} />
  </>
  const running = pose === 'dash'
  return <>
    <Tail pose={pose} />
    {running && [33, 77].map(x => <g key={x} transform={`translate(${x} 62)`}>
      <path className="cat-stride" fill={shade} d="M-7 0L-6 16Q-13 23 -2 23H3Q9 23 7 12L7 0Z" />
    </g>)}
    <g className="cat-torso">
      <path d={running ? 'M25 61Q35 38 70 43Q96 44 97 63Q99 77 82 77H41Q24 77 25 61Z'
        : 'M23 66Q35 37 70 43Q94 44 98 65Q100 75 95 78Q96 85 87 85H77L74 81H38Q19 82 23 66Z'} />
      <path stroke="none" fill={shade} d="M75 46Q77 55 71 59L69 46M82 48Q84 56 78 62Q78 52 76 46M90 54Q92 61 86 65L86 50" />
      {running ? [46, 87].map(x => <g key={x} transform={`translate(${x} 62)`}>
        <g className="cat-stride cat-near">
          <path d="M-7 0L-6 14Q-13 24 -2 24H2Q9 24 7 13L7 0" />
          <path fill={cream} stroke="none" d="M-6 16Q2 13 6 16Q8 23 1 23H-3Q-10 23 -6 16" />
        </g>
      </g>) : <>
        <path fill={cream} d="M25 57Q18 67 24 77Q20 85 31 85H36Q42 85 42 80Q48 82 57 79Q69 75 64 57" />
        {pose !== 'wash' && <>
          <path d="M64 65Q67 71 63 78Q63 86 56 86H50Q43 85 46 78L46 73" />
          <path fill={cream} stroke="none" d="M47 79Q54 75 62 79Q62 85 56 85H50Q45 85 47 79Z" />
          <path strokeWidth="1.35" fill="none" d="M51 85v-3m4 3v-2" />
        </>}
        <path strokeWidth="1.35" d="M29 84v-3m4 3v-2" />
        <path fill={cream} stroke="none" d="M77 80Q83 76 94 79Q94 84 87 84H78Z" />
        <path strokeWidth="1.35" d="M81 84v-2m4 2v-2" />
      </>}
    </g>
    <Collar />
  </>
}

function Head({ pose, portrait }: { pose: CatPose; portrait: boolean }) {
  const sleepy = pose === 'nap' || pose === 'loaf' || pose === 'stretch'
  const stalking = !portrait && (pose === 'stalk' || pose === 'hunt')
  const closed = sleepy || pose === 'wash' || pose === 'purr' || pose === 'knead' || pose === 'gift'
  const wide = pose === 'stalk' || pose === 'hunt' || pose === 'box' || pose === 'watch'
  return <g className="cat-head">
    <g className="cat-nod">
      <path d="M48 13Q56 13 64 20L68 33" />
      <g className="cat-ear">
        <path d={stalking ? 'M44 18Q70 2 73 9Q74 17 70 31' : 'M44 18Q63 2 67 6Q72 13 70 31'} />
        <path fill={blush} stroke="none" d={stalking ? 'M55 17Q62 12 69 12L67 25Q61 18 55 17' : 'M55 17Q60 11 65 11Q67 16 66 25Q62 19 55 17'} />
      </g>
      <path d={stalking ? 'M70 31C82 52 64 62 40 62S-1 51 10 31Q5 17 7 9Q9 3 31 13Q40 11 50 13'
        : 'M70 31C82 52 64 62 40 62S-1 51 10 31Q8 15 14 5Q17 1 31 13Q40 11 50 13'} />
      <path fill={blush} stroke="none" d={stalking ? 'M13 25L11 12Q17 12 25 17Q18 19 13 25' : 'M14 25Q13 16 16 10Q20 11 25 17Q18 20 14 25'} />
      <path fill={shade} stroke="none" d="M35 13Q40 12 44 13Q42 24 40 24Q37 23 35 13M26 17L31 14Q36 26 33 25ZM48 14L53 16Q47 27 46 25ZM9 35L17 38L8 40M71 35L64 38L72 40" />
      <path fill={cream} stroke="none" d="M8 43Q14 39 26 43Q32 45 36 41Q40 37 44 41Q49 45 54 43Q65 39 73 43Q71 61 40 61Q12 61 8 43" />
      <g fill={blush} opacity=".7" stroke="none">
        <ellipse cx="19" cy="45" rx="5" ry="2.7" /><ellipse cx="61" cy="45" rx="5" ry="2.7" />
      </g>
      <g className={closed ? undefined : 'cat-eyes'}>
        {[26, 54].map(x => <g key={x} transform={`translate(${x} 36)`}>
          {closed ? <path d={sleepy ? 'M-6 0Q0 5 6 0' : 'M-6 1Q0 -6 6 1'} strokeWidth="2.6" fill="none" /> : <>
            <ellipse rx={wide ? 6.8 : 6.1} ry={wide ? 7.9 : 7.3} fill="var(--cat-iris)" />
            <g className="cat-pupil" stroke="none">
              <ellipse cy="-.6" rx={wide ? 5.8 : 4.9} ry={wide ? 6.8 : 6.1} fill={ink} />
              <circle cx="-1.8" cy="-3" r={wide ? 1.7 : 2} fill={cream} />
              <circle cx="2.8" cy="1.6" r=".9" fill={cream} />
            </g>
          </>}
        </g>)}
      </g>
      {pose === 'greet' && <path className="cat-lids" opacity="0" d="M20 36q6 5 12 0M48 36q6 5 12 0" strokeWidth="2.6" fill="none" />}
      {pose === 'wash' && <path className="cat-lick" fill={blush} strokeWidth="1.4" d="M37 47Q36 56 41 56Q46 56 44 47Z" />}
      {pose === 'stretch' && <g className="cat-yawn">
        <path fill={ink} d="M33 47C32 61 48 61 47 47Q40 49 33 47Z" />
        <path fill={blush} stroke="none" d="M35 53Q40 50 45 53Q40 60 35 53" />
      </g>}
      {!portrait && (pose === 'gift' || pose === 'carry') && <g className="cat-gift">
        <path fill={blush} d="M20 55Q31 41 49 52Q54 47 61 47L58 54L61 62Q55 62 49 57Q32 69 20 55Z" />
        <path fill={cream} stroke="none" d="M23 56Q33 60 49 55Q33 67 23 56" />
        <path fill="none" strokeWidth="1.3" d="M33 49Q37 54 33 59M40 52q3 2 0 4m4-3 1 1-1 1" />
        <circle cx="27" cy="54" r="1.8" fill={ink} stroke="none" />
      </g>}
      <path strokeWidth="1.55" d="M40 43V46Q37 50 34 46M40 46Q43 50 46 46" fill="none" />
      <path fill={blush} strokeWidth="1.25" d="M37 42Q40 40 43 42Q40 47 37 42Z" />
      <path strokeWidth="1.4" d="M13 45L3 43M14 49L4 51M67 45L77 43M66 49L76 51" />
    </g>
  </g>
}

function Foreground({ pose }: { pose: CatPose }) {
  switch (pose) {
    case 'stalk':
    case 'hunt':
    case 'nap':
    case 'knead':
      return <>
        <g className="cat-forelegs"><Paws kneading={pose === 'knead'} /></g>
        {pose === 'nap' && <g fill="none" strokeWidth="3" stroke="var(--accent-foreground)">
          <path className="cat-snooze" d="M76 29h8l-8 9h8" />
          <path className="cat-snooze" d="M90 13h12L90 26h12" />
        </g>}
      </>
    case 'wash':
      return <g className="cat-wash">
        <path d="M66 68Q58 63 56 52Q54 46 48 49Q38 52 44 62L52 76Q59 87 65 77" />
        <path fill={cream} stroke="none" d="M46 64L44 60Q40 53 48 50Q55 47 56 56L57 59Q50 59 46 64" />
        <path fill="none" strokeWidth="1.4" d="M46 50l2 3m3-4 1 3" />
      </g>
    case 'snack':
      return <g>
        <ellipse cx="36" cy="72" rx="24" ry="6" fill={cream} />
        <g fill={shade} strokeWidth="1.3">
          {[21, 28, 35, 42, 49].map((x, i) => <circle key={x} cx={x} cy={71 - i % 2 * 3} r="4" />)}
        </g>
        <path fill={blush} d="M12 72Q34 78 60 72L65 85Q38 91 7 85Z" />
        <path fill={cream} stroke="none" d="M28 81Q33 75 41 81Q33 87 28 81M40 81L45 77V85Z" />
      </g>
    case 'watch':
      return <g className="cat-bird" strokeWidth="1.6">
        <path fill="var(--cat-iris)" d="M82 15L88 16Q91 8 98 13L102 15L99 17Q96 26 86 20Z" />
        <path className="cat-wing" fill={cream} d="M94 17Q92 10 84 9Q84 18 94 17Z" />
        <circle fill={ink} cx="96" cy="15" r=".5" />
      </g>
    case 'purr':
      return <g className="cat-purr" fill="none" stroke={blush} strokeWidth="2.5">
        <path d="M83 32q6-6 0-12" /><path d="M91 35q9-9 0-18" /><path d="M99 38q12-12 0-24" />
      </g>
    case 'idle':
      return <path stroke="none" d="M90 5C91 12 93 14 99 15Q91 16 90 25Q89 16 81 15Q89 14 90 5M106 17Q107 22 112 23Q107 24 106 30Q105 24 100 23Q105 22 106 17" />
    default:
      return null
  }
}

/** Keep the portrait recognizable at icon size. Props and limbs belong only to the full illustration. */
export function AssistantCat({ portrait = false, pose = 'idle', working = false, resting = false }: {
  portrait?: boolean; pose?: CatPose; working?: boolean; resting?: boolean
}) {
  const shown = resting ? 'box' : working ? 'hunt' : pose
  return <svg aria-hidden="true" viewBox={portrait ? '2 -5 76 76' : '-4 -7 128 104'}
    className={portrait ? 'assistant-cat size-7' : 'assistant-cat size-full'}
    data-pose={shown} data-portrait={portrait || undefined} data-mood={resting ? 'rest' : working ? 'work' : 'idle'}
    stroke={ink} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill={gold}>
    {!portrait && <ellipse className="cat-shadow" cx="60" cy="85" rx="50" ry="4" stroke="none" fill="currentColor" opacity=".09" />}
    <g className="cat-actor">
      {!portrait && <Body pose={shown} />}
      <Head pose={shown} portrait={portrait} />
      {!portrait && <Foreground pose={shown} />}
    </g>
    {shown === 'box' && <g className="cat-box">
      {portrait ? <>
        <path fill={shade} d="M-6 58h92v14H-6z" />
        <path fill={cream} stroke="none" d="M-6 58h92v3H-6z" />
      </> : <>
        <path fill={gold} d="M14 52L2 43 14 45Z" />
        <path fill={gold} d="M106 52l14-10-26 4Z" />
        <path fill={shade} d="M14 52h92v33H14z" />
        <path fill={cream} stroke="none" d="M14 52h92v3H14z" />
        <path fill={cream} stroke="none" d="M50 62h20v10H50z" />
      </>}
    </g>}
  </svg>
}
