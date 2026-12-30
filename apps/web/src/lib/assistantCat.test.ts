import { describe, expect, it } from 'vitest'
import { CAT_DOZE_EARLY_MS, CAT_DOZE_MS, CAT_GATE_MS, CAT_IDLE, CAT_MOMENTS, CAT_PAUSE, DASH_GAP_MS, PET_DELAY_MS, PET_LOG, PET_SULK_MS,
  PET_WINDOW_MS, broughtGift, gateOpen, momentLength, nextMoment, pauseLength, petReaction, shouldDoze, workPose, type CatActivity,
  type CatCycle } from './assistantCat'

// 固定种子的伪随机数，让模拟可重复。
function seeded(seed: number) {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/** 模拟若干轮完整的「醒来—活动—休息」，返回各类活动占时比例和逐轮序列。 */
function simulate(hour: number, cycles: number, month = 11) {
  const roll = seeded(hour + 7)
  const time: Record<string, number> = {}
  const runs: CatActivity[][] = []
  let total = 0
  for (let i = 0; i < cycles; i++) {
    const run: CatActivity[] = []
    let cycle: CatCycle = { stage: 'wake', left: 0 }
    for (let step = 0; step < 20; step++) {
      const { pose, next } = nextMoment(cycle, { hour, month }, roll())
      run.push(pose)
      cycle = next
      const ms = momentLength(pose, hour, roll()) + pauseLength(pose, roll())
      time[pose] = (time[pose] ?? 0) + ms
      total += ms
      if (next.stage === 'wake') break
    }
    runs.push(run)
  }
  const share = Object.fromEntries(Object.entries(time).map(([pose, ms]) => [pose, ms / total]))
  return { share, runs }
}

describe('小猫按家猫的节奏过一天', () => {
  it('睡着和打盹占一大半，撒欢只占零头', () => {
    for (const hour of [3, 10, 14, 18, 22]) {
      const { share } = simulate(hour, 300)
      // 家猫一天睡和打盹占六到八成，夜里更多；网页里的猫再安静一些。
      expect(share.nap! + share.loaf!, `休息占比 ${hour} 点`).toBeGreaterThan(0.65)
      expect(share.nap! + share.loaf!, `休息占比 ${hour} 点`).toBeLessThan(0.9)
      expect(share.dash ?? 0, `撒欢占比 ${hour} 点`).toBeLessThan(0.06)
    }
  })

  it('醒来先伸懒腰，吃完接着洗脸，然后去睡', () => {
    for (const hour of [3, 10, 18]) {
      for (const run of simulate(hour, 200).runs) {
        expect(run[0]).toBe('stretch')
        expect(run[run.length - 1] === 'nap' || run[run.length - 1] === 'loaf').toBe(true)
        run.slice(1).forEach((pose, i) => {
          if (pose === 'snack') expect(run[i + 2]).toBe('wash')
          else expect(pose).not.toBe(run[i])
        })
        const first = run.indexOf('nap')
        expect(first).toBeGreaterThan(0)
        expect(run.slice(first).every(pose => pose === 'nap' || pose === 'loaf')).toBe(true)
      }
    }
  })

  it('夜里不撒欢且睡得更久，黄昏比中午活跃，夏天的活跃时段更长', () => {
    expect(simulate(2, 400).share.dash ?? 0).toBe(0)
    expect(simulate(2, 400).runs.some(run => run.includes('knead'))).toBe(true)
    const dusk = simulate(18, 400).share
    const noon = simulate(14, 400).share
    expect(dusk.dash!).toBeGreaterThan(noon.dash! * 2)
    expect(dusk.nap! + dusk.loaf!).toBeLessThan(noon.nap! + noon.loaf!)
    // 晚上八点：十二月已经安静下来，七月还在晨昏时段里。
    expect(simulate(20, 400, 6).share.dash!).toBeGreaterThan(simulate(20, 400, 11).share.dash! * 2)
    expect(momentLength('nap', 2)).toBeGreaterThan(momentLength('nap', 10))
    expect(momentLength('nap', 13)).toBeGreaterThan(momentLength('nap', 10))
    expect(momentLength('wash', 2)).toBe(CAT_MOMENTS.wash.ms)
  })

  it('休息的时长在基准上浮动两成，醒来和吃完后只顿一下，其余时候先坐一会儿', () => {
    // 小睡以分钟计而不是十几秒，两段活动之间要能看到猫只是坐着。
    expect(CAT_MOMENTS.nap.ms).toBeGreaterThanOrEqual(45_000)
    expect(CAT_MOMENTS.loaf.ms).toBeGreaterThanOrEqual(20_000)
    expect(CAT_IDLE[0]).toBeGreaterThanOrEqual(5000)
    expect(momentLength('nap', 10, 0)).toBe(Math.round(CAT_MOMENTS.nap.ms * 0.8))
    expect(momentLength('nap', 10, 1)).toBe(Math.round(CAT_MOMENTS.nap.ms * 1.2))
    expect(momentLength('loaf', 10, 0.5)).toBe(CAT_MOMENTS.loaf.ms)
    for (const pose of ['stretch', 'snack', 'nap', 'loaf'] as const) {
      expect(pauseLength(pose, 0), pose).toBe(CAT_PAUSE[0])
      expect(pauseLength(pose, 1), pose).toBe(CAT_PAUSE[1])
    }
    for (const pose of ['wash', 'watch', 'knead', 'dash'] as const) {
      expect(pauseLength(pose, 0), pose).toBe(CAT_IDLE[0])
      expect(pauseLength(pose, 1), pose).toBe(CAT_IDLE[1])
    }
  })

  it('撒欢间隔不够就不安排撒欢', () => {
    const roll = seeded(99)
    for (let i = 0; i < 500; i++) {
      expect(nextMoment({ stage: 'active', left: 2, previous: 'wash' }, { hour: 18, month: 11 }, roll(), false).pose).not.toBe('dash')
    }
    expect(DASH_GAP_MS).toBeGreaterThanOrEqual(20 * 60_000)
  })

  it('每个活动都有时长和不超过四个字的心情，同样的输入得到同样的结果', () => {
    for (const [pose, moment] of Object.entries(CAT_MOMENTS)) {
      expect(moment.ms, pose).toBeGreaterThan(0)
      expect(moment.mood.length, pose).toBeLessThanOrEqual(4)
    }
    const cycle: CatCycle = { stage: 'active', left: 2, previous: 'wash' }
    expect(nextMoment(cycle, { hour: 18, month: 11 }, 0.3)).toEqual(nextMoment(cycle, { hour: 18, month: 11 }, 0.3))
    expect(nextMoment({ stage: 'wake', left: 0 }, { hour: 10, month: 11 }, 0.1).pose).toBe('stretch')
    expect(nextMoment({ stage: 'active', left: 2, previous: 'snack' }, { hour: 10, month: 11 }, 0.9).pose).toBe('wash')
    expect(nextMoment({ stage: 'rest', left: 1, previous: 'loaf' }, { hour: 10, month: 11 }, 0.4).pose).toBe('nap')
  })
})

describe('用户在场与否决定猫动不动', () => {
  it('停手三秒内不开始新活动，打盹不受影响', () => {
    expect(gateOpen(1000, 1000 + CAT_GATE_MS - 1)).toBe(false)
    expect(gateOpen(1000, 1000 + CAT_GATE_MS)).toBe(true)
    expect(CAT_GATE_MS).toBe(3000)
  })

  it('五分钟没动静就睡沉，午后和深夜两分钟就睡', () => {
    expect(shouldDoze(0, CAT_DOZE_MS - 1, 10)).toBe(false)
    expect(shouldDoze(0, CAT_DOZE_MS, 10)).toBe(true)
    expect(shouldDoze(0, CAT_DOZE_EARLY_MS - 1, 13)).toBe(false)
    expect(shouldDoze(0, CAT_DOZE_EARLY_MS, 13)).toBe(true)
    expect(shouldDoze(0, CAT_DOZE_EARLY_MS, 23)).toBe(true)
    expect(shouldDoze(0, CAT_DOZE_EARLY_MS, 15)).toBe(false)
  })
})

describe('摸猫', () => {
  it('连摸到第三下猫嫌多，之后一会儿不理人，再摸又好了', () => {
    // 逐次推进：前两下呼噜，第三下转头。
    let step = petReaction(PET_LOG, 1000)
    expect(step.result).toBe('purr')
    step = petReaction(step.next, 1500)
    expect(step.result).toBe('purr')
    step = petReaction(step.next, 2000)
    expect(step.result).toBe('enough')
    expect(step.next.sulkUntil).toBe(2000 + PET_SULK_MS)
    expect(petReaction(step.next, 2500).result).toBe('ignore')
    expect(petReaction(step.next, 2000 + PET_SULK_MS - 1).result).toBe('ignore')
    expect(petReaction(step.next, 2000 + PET_SULK_MS).result).toBe('purr')
  })

  it('隔得够久的抚摸不会累积', () => {
    let step = petReaction(PET_LOG, 0)
    step = petReaction(step.next, PET_WINDOW_MS)
    step = petReaction(step.next, PET_WINDOW_MS * 2)
    expect(step.result).toBe('purr')
    expect(step.next.sulkUntil).toBe(0)
  })

  it('摸猫回应延迟一拍，给双击留出取消的余地', () => {
    expect(PET_DELAY_MS).toBeGreaterThanOrEqual(200)
    expect(PET_DELAY_MS).toBeLessThanOrEqual(350)
  })
})

describe('助理状态对应猫的动作', () => {
  it('排队时盯着，处理时蓄势，委派时叼着走开，连不上就躲进纸箱', () => {
    expect(workPose('queued')).toBe('stalk')
    expect(workPose('running')).toBe('hunt')
    expect(workPose('delegated')).toBe('carry')
    expect(workPose('unavailable')).toBe('box')
  })

  it('只有今天完成的轮数变多才算叼回东西，跨天和没有数据都不触发', () => {
    expect(broughtGift({ today: '2026-12-31', count: 3 }, { today: '2026-12-31', count: 4 })).toBe(true)
    expect(broughtGift({ today: '2026-12-31', count: 3 }, { today: '2026-12-31', count: 3 })).toBe(false)
    expect(broughtGift({ today: '2026-12-31', count: 3 }, { today: '2027-01-01', count: 1 })).toBe(false)
    expect(broughtGift(null, { today: '2026-12-31', count: 1 })).toBe(false)
    expect(broughtGift({ today: '2026-12-31', count: 3 }, null)).toBe(false)
    expect(broughtGift({ today: '2026-12-31', count: 3 }, { today: '2026-12-31', count: 2 })).toBe(false)
  })
})
