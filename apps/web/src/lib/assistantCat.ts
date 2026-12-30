/** 插画姿势。idle 端坐张望；loaf 母鸡蹲打盹；nap 蜷睡；stretch 醒后仰身打哈欠；wash 舔爪洗脸；snack 吃猫粮；
 * dash 撒欢；knead 踩奶；watch 抬头看鸟；purr 被摸时呼噜；enough 摸多了转过头去；stalk 排队时伏低盯着；
 * hunt 处理问题时蓄势待发；gift 叼回一条鱼；carry 委派时叼着猎物走开；greet 竖起尾巴迎人；box 离线时躲进纸箱。 */
export type CatPose =
  | 'idle' | 'loaf' | 'nap' | 'stretch' | 'wash' | 'snack' | 'dash' | 'knead' | 'watch'
  | 'purr' | 'enough' | 'stalk' | 'hunt' | 'gift' | 'carry' | 'greet' | 'box'
/** 空闲时猫自己安排的活动。 */
export type CatActivity = 'loaf' | 'nap' | 'stretch' | 'wash' | 'snack' | 'dash' | 'knead' | 'watch'
/** 由用户或平台触发的动作，不进入日常安排。 */
export type CatEvent = 'purr' | 'gift' | 'greet' | 'enough'

export interface CatMoment {
  /** 基准时长，毫秒。休息类会按时段和随机数浮动。 */
  ms: number
  /** 心情徽章上的文字，不超过四个字。 */
  mood: string
}

/** 各活动的时长与心情。休息类以分钟计，活动类只有几秒，对应家猫一天里大半在睡、醒时理毛、少量多餐、短促玩耍。 */
export const CAT_MOMENTS: Record<CatActivity | CatEvent, CatMoment> = {
  loaf: { ms: 20000, mood: '眯着呢' },
  nap: { ms: 48000, mood: '睡着了' },
  stretch: { ms: 2400, mood: '伸懒腰' },
  wash: { ms: 4200, mood: '洗脸中' },
  snack: { ms: 3600, mood: '吃猫粮' },
  dash: { ms: 2400, mood: '撒欢' },
  knead: { ms: 3600, mood: '踩奶' },
  watch: { ms: 5200, mood: '看鸟呢' },
  purr: { ms: 2200, mood: '呼噜噜' },
  gift: { ms: 6000, mood: '叼回来啦' },
  greet: { ms: 3000, mood: '蹭蹭你' },
  enough: { ms: 3000, mood: '摸够啦' },
}

/** 两段活动之间端坐张望的时长范围：猫多数时间只是坐着，偶尔动一下。 */
export const CAT_IDLE: readonly [number, number] = [6000, 14000]
/** 醒来、吃完、睡醒前后只顿一下就接下一个动作。 */
export const CAT_PAUSE: readonly [number, number] = [1800, 3200]
/** 离开这么久再回来，猫会迎上来。 */
export const GREET_AFTER_MS = 60_000
/** 两次迎人之间至少隔这么久，切换页面不重复。 */
export const GREET_INTERVAL_MS = 5 * 60_000
/** 用户正在敲键盘或点鼠标时猫不开始新的活动，停手这么久才播；打盹不受影响。 */
export const CAT_GATE_MS = 3000
export const CAT_GATE_RECHECK_MS = 2000
/** 这么久没碰键鼠猫就地睡沉，直到有动静才醒；午后和深夜来得更快。 */
export const CAT_DOZE_MS = 5 * 60_000
export const CAT_DOZE_EARLY_MS = 2 * 60_000
/** 两次撒欢至少隔这么久。 */
export const DASH_GAP_MS = 20 * 60_000
/** 摸猫：单击延迟一拍再回应，给双击留出取消的余地；一段时间内连摸到第三下猫会嫌多，之后一会儿不理人。 */
export const PET_DELAY_MS = 300
export const PET_WINDOW_MS = 10_000
export const PET_LIMIT = 3
export const PET_SULK_MS = 20_000

/** 一轮「醒来—活动—休息」进行到哪一步。 */
export interface CatCycle {
  stage: 'wake' | 'active' | 'rest'
  /** 这一段还剩几个活动。 */
  left: number
  /** 上一个活动，用来避免重复并衔接顺序。 */
  previous?: CatActivity
}

export interface CatClock {
  hour: number
  /** 0 到 11。 */
  month: number
}

const restful = (hour: number) => hour >= 0 && hour < 5
const drowsy = (hour: number) => (hour >= 12 && hour < 14) || hour >= 23
/** 晨昏是猫一天里最活跃的时段；夏天亮得早黑得晚，窗口更宽（Smit 2024）。 */
const playful = (hour: number, month: number) => {
  const summer = month >= 3 && month < 9
  return summer ? (hour >= 5 && hour < 9) || (hour >= 20 && hour < 23) : (hour >= 6 && hour < 8) || (hour >= 16 && hour < 19)
}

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

/** 猫接下来做什么。醒来先伸懒腰；活动按一天中的时段抽取，吃完了接着洗脸；然后睡着与打盹交替，夜里睡得更久。
 * canDash 为假时不安排撒欢，用来保证两次撒欢之间隔够时间。 */
export function nextMoment(cycle: CatCycle, clock: CatClock, roll: number, canDash = true): { pose: CatActivity; next: CatCycle } {
  const { hour } = clock
  const lively = playful(hour, clock.month)
  const activities = lively ? 2 + Math.floor(roll * 2) : 1 + Math.floor(roll * 2)
  if (cycle.stage === 'wake') return { pose: 'stretch', next: { stage: 'active', left: activities, previous: 'stretch' } }
  if (cycle.stage === 'active') {
    const pose: CatActivity = cycle.previous === 'snack' ? 'wash'
      : cycle.left === 1 && cycle.previous !== 'knead' && roll < 0.5 ? 'knead'
      : pick({ wash: 3, snack: 3, watch: lively ? 2 : 3, knead: 2, dash: canDash && !restful(hour) ? (lively ? 4 : 1) : 0,
        [cycle.previous ?? 'dash']: 0 }, roll)
    // 吃完饭要留一段来洗脸，然后才去睡。
    const more = cycle.left > 1 || pose === 'snack'
    return { pose, next: more ? { stage: 'active', left: Math.max(1, cycle.left - 1), previous: pose } : { stage: 'rest', left: 2 + Math.floor(roll * 2), previous: pose } }
  }
  const pose: CatActivity = cycle.previous === 'nap' ? 'loaf' : 'nap'
  return { pose, next: cycle.left > 1 ? { ...cycle, left: cycle.left - 1, previous: pose } : { stage: 'wake', left: 0 } }
}

/** 活动持续多久：夜里和午后睡得更沉，休息类在基准上浮动两成；roll 取 0 到 1。 */
export function momentLength(pose: CatActivity | CatEvent, hour: number, roll = 0.5): number {
  const ms = CAT_MOMENTS[pose].ms
  if (pose !== 'nap' && pose !== 'loaf') return ms
  const depth = restful(hour) ? 1.4 : drowsy(hour) ? 1.2 : 1
  return Math.round(ms * depth * (0.8 + 0.4 * roll))
}

/** 播完一个活动、开始下一个之前端坐多久。醒来和吃完后紧接着下一个动作，其余时候先坐一会儿。 */
export function pauseLength(pose: CatActivity | CatEvent, roll = 0.5): number {
  const brief = pose === 'nap' || pose === 'loaf' || pose === 'snack' || pose === 'stretch'
  const [low, high] = brief ? CAT_PAUSE : CAT_IDLE
  return Math.round(low + roll * (high - low))
}

/** 用户停手够久，猫才开始下一个活动。 */
export function gateOpen(lastInputAt: number, now: number): boolean {
  return now - lastInputAt >= CAT_GATE_MS
}

/** 这么久没动静猫就睡沉，不再自己醒。 */
export function shouldDoze(lastInputAt: number, now: number, hour: number): boolean {
  return now - lastInputAt >= (drowsy(hour) ? CAT_DOZE_EARLY_MS : CAT_DOZE_MS)
}

export interface PetLog {
  /** 最近几下摸猫的时间。 */
  recent: number[]
  /** 到这个时候为止猫都不理人。 */
  sulkUntil: number
}
export const PET_LOG: PetLog = { recent: [], sulkUntil: 0 }

/** 摸一下猫的反应：连摸太多会嫌多（转头不理一会儿），那段时间里再摸也没有反应。 */
export function petReaction(log: PetLog, now: number): { result: 'purr' | 'enough' | 'ignore'; next: PetLog } {
  if (now < log.sulkUntil) return { result: 'ignore', next: log }
  const recent = [...log.recent.filter(at => now - at < PET_WINDOW_MS), now]
  if (recent.length >= PET_LIMIT) return { result: 'enough', next: { recent: [], sulkUntil: now + PET_SULK_MS } }
  return { result: 'purr', next: { recent, sulkUntil: 0 } }
}

/** 助理忙碌时的姿势：排队是伏低盯着，处理时蓄势待发，委派是叼着走开，连不上是躲进纸箱。 */
export function workPose(state: 'queued' | 'running' | 'delegated' | 'unavailable'): CatPose {
  return state === 'queued' ? 'stalk' : state === 'unavailable' ? 'box' : state === 'delegated' ? 'carry' : 'hunt'
}

/** 今天完成的轮数比上次看到的多，猫才算叼回了东西；跨天重新计数不触发。 */
export function broughtGift(before: { today: string; count: number } | null, after: { today: string; count: number } | null): boolean {
  return !!before && !!after && before.today === after.today && after.count > before.count
}
