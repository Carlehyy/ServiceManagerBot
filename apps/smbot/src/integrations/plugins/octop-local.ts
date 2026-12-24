import { z } from "zod"
import { TurnError } from "../../personal-assistant/registry.js"

const length = { mm: 0.001, cm: 0.01, m: 1, km: 1000, mi: 1609.344, ft: 0.3048, in: 0.0254, yd: 0.9144 }
const mass = { mg: 0.000001, g: 0.001, kg: 1, t: 1000, lb: 0.45359237, oz: 0.028349523125, jin: 0.5 }
const unit = z
  .enum(["mm", "cm", "m", "km", "mi", "ft", "in", "yd", "mg", "g", "kg", "t", "lb", "oz", "jin", "c", "f", "k"])
  .describe("长度、质量或温度的单位符号。jin=市斤，c=摄氏度，f=华氏度，k=开尔文。")
export const convertSchema = z.strictObject({ value: z.number().min(-1e15).max(1e15), from_unit: unit, to_unit: unit })
export function convertUnit({ value, from_unit: from, to_unit: to }: z.infer<typeof convertSchema>) {
  const scale: Record<string, number> | undefined = from in length ? length : from in mass ? mass : undefined
  let result: number
  if (scale && to in scale) result = (value * scale[from]!) / scale[to]!
  else if (!scale && !(to in length) && !(to in mass)) {
    const c = from === "f" ? ((value - 32) * 5) / 9 : from === "k" ? value - 273.15 : value
    if (c < -273.15 - 1e-10) throw new TurnError("温度不能低于绝对零度。")
    result = to === "f" ? (c * 9) / 5 + 32 : to === "k" ? c + 273.15 : c
    if (Math.abs(result) < 1e-10) result = 0
  } else throw new TurnError("请选择同一类单位，例如长度与长度、质量与质量。")
  return { value, from_unit: from, to_unit: to, result: Number(result.toPrecision(13)) }
}

// Original examples; no dictionary request, member state or remote code.
const words = [
  ["ambiguous", "/æmˈbɪɡjuəs/", "有歧义的", "The map was clear, but the street sign was ambiguous."],
  ["authentic", "/ɔːˈθentɪk/", "真实的，正宗的", "A local cook showed us how to make authentic dumplings."],
  ["compromise", "/ˈkɒmprəmaɪz/", "折中办法，妥协", "We reached a compromise on the meeting time."],
  ["concise", "/kənˈsaɪs/", "简明的", "Her concise notes fit on a single page."],
  ["curiosity", "/ˌkjʊəriˈɒsəti/", "好奇心", "The locked box caught my attention and sparked my curiosity."],
  ["deliberate", "/dɪˈlɪbərət/", "有意的，深思熟虑的", "Leaving that space blank was a deliberate choice."],
  ["diligent", "/ˈdɪlɪdʒənt/", "勤勉的", "A diligent editor checked every date in the book."],
  ["eloquent", "/ˈeləkwənt/", "有说服力的，善于表达的", "He made an eloquent case for a new library."],
  ["empathy", "/ˈempəθi/", "同理心", "Listening without interrupting is one way to show empathy."],
  ["fragment", "/ˈfræɡmənt/", "碎片，片段", "I found a fragment of blue glass in the sand."],
  ["gratitude", "/ˈɡrætɪtjuːd/", "感激", "We planted a tree to express our gratitude."],
  ["hypothesis", "/haɪˈpɒθəsɪs/", "假设", "We need more observations to test this hypothesis."],
  ["inevitable", "/ɪnˈevɪtəbl/", "不可避免的", "With both bridges closed, delays were inevitable."],
  ["innovative", "/ˈɪnəveɪtɪv/", "创新的", "The school found an innovative way to reuse rainwater."],
  ["intricate", "/ˈɪntrɪkət/", "复杂精细的", "Look closely at the intricate pattern on the bowl."],
  ["meticulous", "/məˈtɪkjələs/", "一丝不苟的", "The gardener kept meticulous records of each seed."],
  ["navigate", "/ˈnævɪɡeɪt/", "导航，找到方向", "We used the stars to navigate at night."],
  ["obsolete", "/ˈɒbsəliːt/", "过时的", "We replaced an obsolete printer last week."],
  ["perspective", "/pəˈspektɪv/", "视角", "From a child's perspective, the room looked enormous."],
  ["pragmatic", "/præɡˈmætɪk/", "务实的", "Sharing a taxi was the most pragmatic solution."],
  ["priority", "/praɪˈɒrəti/", "优先事项", "Our first priority was to find a quiet place to work."],
  ["relevant", "/ˈreləvənt/", "相关的", "Please attach the relevant pages to your reply."],
  ["resilience", "/rɪˈzɪliəns/", "韧性，恢复力", "The young trees showed remarkable resilience after the storm."],
  [
    "serendipity",
    "/ˌserənˈdɪpəti/",
    "意外发现美好事物的机缘",
    "It was pure serendipity that we met again in that tiny shop.",
  ],
  ["sustainable", "/səˈsteɪnəbl/", "可持续的", "The team settled into a sustainable work routine."],
  ["tenacious", "/təˈneɪʃəs/", "坚韧不拔的", "The tenacious runner finished the race in the rain."],
  ["threshold", "/ˈθreʃhəʊld/", "门槛，阈值", "An alarm sounds when the temperature crosses this threshold."],
  ["versatile", "/ˈvɜːsətaɪl/", "多用途的", "This versatile pan works on the stove and in the oven."],
  ["volatile", "/ˈvɒlətaɪl/", "易变的", "Fuel prices were volatile last winter."],
  ["wholesome", "/ˈhəʊlsəm/", "有益身心的", "We cooked a wholesome meal with fresh vegetables."],
] as const
export const englishSchema = z.strictObject({
  word: z
    .string()
    .trim()
    .regex(/^[a-zA-Z]{1,32}$/)
    .optional()
    .describe("每日一词省略此项，查指定单词时只查本地词表。"),
})
export function dailyWord(word?: string, now = Date.now()) {
  const local = now + 8 * 3600000
  const row = word
    ? words.find(([key]) => key === word.toLowerCase())
    : words[Math.floor(local / 86400000) % words.length]
  if (!row) throw new TurnError("本地词表暂未收录这个单词，可以试试「每日英语」。")
  const [term, phonetic, meaning, example] = row
  return { word: term, phonetic, meaning, example, date: word ? undefined : new Date(local).toISOString().slice(0, 10) }
}
