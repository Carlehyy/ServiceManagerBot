import { describe, expect, it } from 'vitest'
import { CAT_MOMENTS, CAT_PAUSE, broughtGift, momentLength, nextMoment, workPose, type CatActivity, type CatCycle } from './assistantCat'

// 固定种子的伪随机数，让模拟可重复。
function seeded(seed: number) {
  let state = seed
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

/** 模拟若干轮完整的「醒来—活动—休息」，返回各类活动占时比例和逐轮序列。 */
function simulate(hour: number, cycles: number) {
  const roll = seeded(hour + 7)
  const time: Record<string, number> = {}
  const runs: CatActivity[][] = []
  let total = 0
  for (let i = 0; i < cycles; i++) {
    const run: CatActivity[] = []
    let cycle: CatCycle = { stage: 'wake', left: 0 }
    for (let step = 0; step < 20; step++) {
      const { pose, next } = nextMoment(cycle, hour, roll())
      run.push(pose)
      cycle = next
      const ms = momentLength(pose, hour) + (CAT_PAUSE[0] + CAT_PAUSE[1]) / 2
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

  it('夜里不撒欢且睡得更久，清晨和黄昏最活跃', () => {
    expect(simulate(2, 400).share.dash ?? 0).toBe(0)
    expect(simulate(2, 400).runs.some(run => run.includes('knead'))).toBe(true)
    const dusk = simulate(18, 400).share
    const noon = simulate(14, 400).share
    expect(dusk.dash!).toBeGreaterThan(noon.dash! * 2)
    expect(dusk.nap! + dusk.loaf!).toBeLessThan(noon.nap! + noon.loaf!)
    expect(momentLength('nap', 2)).toBeGreaterThan(momentLength('nap', 10))
    expect(momentLength('nap', 13)).toBeGreaterThan(momentLength('nap', 10))
    expect(momentLength('wash', 2)).toBe(CAT_MOMENTS.wash.ms)
  })

  it('每个活动都有时长和不超过四个字的心情，同样的输入得到同样的结果', () => {
    for (const [pose, moment] of Object.entries(CAT_MOMENTS)) {
      expect(moment.ms, pose).toBeGreaterThan(0)
      expect(moment.mood.length, pose).toBeLessThanOrEqual(4)
    }
    const cycle: CatCycle = { stage: 'active', left: 2, previous: 'wash' }
    expect(nextMoment(cycle, 18, 0.3)).toEqual(nextMoment(cycle, 18, 0.3))
    expect(nextMoment({ stage: 'wake', left: 0 }, 10, 0.1).pose).toBe('stretch')
    expect(nextMoment({ stage: 'active', left: 2, previous: 'snack' }, 10, 0.9).pose).toBe('wash')
    expect(nextMoment({ stage: 'rest', left: 1, previous: 'loaf' }, 10, 0.4).pose).toBe('nap')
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
