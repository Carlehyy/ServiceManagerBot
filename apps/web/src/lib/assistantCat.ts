/** 插画姿势。idle 端坐张望；loaf 母鸡蹲打盹；nap 蜷睡；stretch 醒后仰身打哈欠；wash 舔爪洗脸；snack 吃猫粮；
 *  dash 撒欢；knead 踩奶；watch 抬头看鸟；purr 被摸时呼噜；stalk 排队时伏低盯着；hunt 处理问题时蓄势待发；
 *  gift 叼回一条鱼；carry 委派时叼着猎物走开；greet 竖起尾巴迎人；box 离线时躲进纸箱。 */
export type CatPose =
  | 'idle' | 'loaf' | 'nap' | 'stretch' | 'wash' | 'snack' | 'dash' | 'knead' | 'watch'
  | 'purr' | 'stalk' | 'hunt' | 'gift' | 'carry' | 'greet' | 'box'
/** 空闲时猫自己安排的活动。 */
export type CatActivity = 'loaf' | 'nap' | 'stretch' | 'wash' | 'snack' | 'dash' | 'knead' | 'watch'

export interface CatMoment {
  /** 持续多少毫秒。 */
  ms: number
  /** 心情徽章上的文字，不超过四个字。 */
  mood: string
}

/** 各活动的时长与心情。休息类占时最长，活动类只有几秒，对应家猫一天里大半在睡、醒时理毛、少量多餐、短促玩耍。 */
export const CAT_MOMENTS: Record<CatActivity | CatEvent, CatMoment> = {
  loaf: { ms: 16000, mood: '眯着呢' },
  nap: { ms: 22000, mood: '睡着了' },
  stretch: { ms: 2400, mood: '伸懒腰' },
  wash: { ms: 4200, mood: '洗脸中' },
  snack: { ms: 3600, mood: '吃猫粮' },
  dash: { ms: 2400, mood: '撒欢' },
  knead: { ms: 3600, mood: '踩奶' },
  watch: { ms: 5200, mood: '看鸟呢' },
  purr: { ms: 2200, mood: '呼噜噜' },
  gift: { ms: 6000, mood: '叼回来啦' },
  greet: { ms: 3000, mood: '蹭蹭你' },
}
/** 由用户或平台触发的动作，不进入日常安排。 */
export type CatEvent = 'purr' | 'gift' | 'greet'

/** 两段活动之间端坐张望的时长范围。 */
export const CAT_PAUSE: readonly [number, number] = [1800, 3200]
/** 离开这么久再回来，猫会迎上来。 */
export const GREET_AFTER_MS = 60_000
/** 两次迎人之间至少隔这么久，切换页面不重复。 */
export const GREET_INTERVAL_MS = 5 * 60_000

/** 一轮「醒来—活动—休息」进行到哪一步。 */
export interface CatCycle {
  stage: 'wake' | 'active' | 'rest'
  /** 这一段还剩几个活动。 */
  left: number
  /** 上一个活动，用来避免重复并衔接顺序。 */
  previous?: CatActivity
}

const restful = (hour: number) => hour >= 0 && hour < 5
const playful = (hour: number) => (hour >= 5 && hour < 8) || (hour >= 17 && hour < 20)

/** 按权重抽一个活动；roll 取 0 到 1。 */
function pick(weights: Partial<Record<CatActivity, number>>, roll: number): CatActivity {
  const entries = Object.entries(weights) as [CatActivity, number][]
  let point = roll * entries.reduce((sum, [, weight]) => sum + weight, 0)
  for (const [pose, weight] of entries) {
    point -= weight
    if (point < 0) return pose
  }
  return entries[entries.length - 1]![0]
}

/** 猫接下来做什么。醒来先伸懒腰；活动按一天中的时段抽取，吃完了接着洗脸；然后睡着与打盹交替，夜里睡得更久。 */
export function nextMoment(cycle: CatCycle, hour: number, roll: number): { pose: CatActivity; next: CatCycle } {
  const activities = playful(hour) ? 2 + Math.floor(roll * 2) : 1 + Math.floor(roll * 2)
  if (cycle.stage === 'wake') return { pose: 'stretch', next: { stage: 'active', left: activities, previous: 'stretch' } }
  if (cycle.stage === 'active') {
    const pose: CatActivity = cycle.previous === 'snack' ? 'wash'
      : cycle.left === 1 && cycle.previous !== 'knead' && roll < 0.5 ? 'knead'
      : pick({ wash: 3, snack: 3, watch: playful(hour) ? 2 : 3, knead: 2, dash: restful(hour) ? 0 : playful(hour) ? 4 : 1, [cycle.previous ?? 'dash']: 0 }, roll)
    // 吃完饭要留一段来洗脸，然后才去睡。
    const more = cycle.left > 1 || pose === 'snack'
    return { pose, next: more ? { stage: 'active', left: Math.max(1, cycle.left - 1), previous: pose } : { stage: 'rest', left: 2 + Math.floor(roll * 2), previous: pose } }
  }
  const pose: CatActivity = cycle.previous === 'nap' ? 'loaf' : 'nap'
  return { pose, next: cycle.left > 1 ? { ...cycle, left: cycle.left - 1, previous: pose } : { stage: 'wake', left: 0 } }
}

/** 活动持续多久：夜里和午后睡得更沉。 */
export function momentLength(pose: CatActivity, hour: number): number {
  const ms = CAT_MOMENTS[pose].ms
  if (pose !== 'nap' && pose !== 'loaf') return ms
  return Math.round(ms * (restful(hour) ? 1.4 : hour >= 12 && hour < 14 ? 1.2 : 1))
}

/** 助理忙碌时的姿势：排队是伏低盯着，处理时蓄势待发，委派是叼着走开，连不上是躲进纸箱。 */
export function workPose(state: 'queued' | 'running' | 'delegated' | 'unavailable'): CatPose {
  return state === 'queued' ? 'stalk' : state === 'unavailable' ? 'box' : state === 'delegated' ? 'carry' : 'hunt'
}

/** 今天完成的轮数比上次看到的多，猫才算叼回了东西；跨天重新计数不触发。 */
export function broughtGift(before: { today: string; count: number } | null, after: { today: string; count: number } | null): boolean {
  return !!before && !!after && before.today === after.today && after.count > before.count
}
