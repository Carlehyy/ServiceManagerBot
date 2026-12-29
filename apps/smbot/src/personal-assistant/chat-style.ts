import type { DatabaseSync } from "node:sqlite"
import { z } from "zod"

const manual = z.uuid()
const edited = /^assistant-reply\/\d+\/edited$/
const emoji = /\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*/gu
const expressions = /辛苦啦|辛苦了|辛苦|多谢|感谢|谢谢|麻烦您|麻烦你|麻烦|劳烦|拜托|有空|方便的话|请问|烦请|请您|您|咱们|咱俩|咱|收到啦|收到|明白|没问题|妥嘞|好嘞|好哒|好滴|好呀|好的|嗯嗯|行哒|没事儿|哈哈+|OK/giu
const finalPart = /[啊呀哈啦哇嘛呢吧呗哦哟哒噢喔嘞嗷]{1,2}$/u
const marks = /[，。！？!?.~～…]+$/u

function authorship(clientId: string, text: string) {
  if (text.length > 180 || /https?:\/\/|\x60{3}|^>|转发自|聊天记录|[\u202a-\u202e\u2066-\u2069]/imu.test(text)) return
  if (edited.test(clientId)) return "本人改稿"
  if (manual.safeParse(clientId).success) return "本人输入"
}

// Count each marker once per message. Require repetitions and weight recent turns more.
function recurring(rows: string[], extract: (s: string) => string[], limit: number) {
  const scores = new Map<string, { count: number; weight: number }>()
  let total = 0
  rows.forEach((row, i) => {
    const weight = 1 / (1 + i / 6)
    total += weight
    for (const item of new Set(extract(row))) {
      const score = scores.get(item) ?? { count: 0, weight: 0 }
      score.count++
      score.weight += weight
      scores.set(item, score)
    }
  })
  return [...scores].filter(([, score]) => score.count >= 2 && score.weight >= total * 0.15)
    .sort((a, b) => b[1].weight - a[1].weight).slice(0, limit).map(([value]) => value)
}

function habits(samples: string[], examples: string[]) {
  if (samples.length < 3) return
  const endings = samples.map(s => s.replace(emoji, "").trimEnd())
  const lengths = samples.map(s => Array.from(s).length).sort((a, b) => a - b)
  return {
    sampleCount: samples.length,
    medianChars: lengths[Math.floor(lengths.length / 2)],
    // Personal nicknames and catchphrases can only come from the existing raw history window.
    openings: recurring(examples, s => s.match(/^[\p{L}]{2,6}(?=[，,！!、\s~～])/u) ?? [], 2),
    expressions: recurring(samples, s => s.match(expressions) ?? [], 4),
    particles: recurring(endings, s => s.replace(marks, "").match(finalPart) ?? [], 2),
    punctuation: recurring(endings, s => [s.match(marks)?.[0].slice(-2) ?? "无句末标点"], 2),
    emoji: recurring(samples, s => s.match(emoji) ?? [], 2),
  }
}

export function replyContext(db: DatabaseSync, me: number, other: number, batch: number[]) {
  const last = batch[batch.length - 1]!
  const pair = [Math.min(me, other), Math.max(me, other)]
  const rows = db.prepare(`
    SELECT sender,time,text,client_id FROM messages WHERE min(sender,recipient)=? AND max(sender,recipient)=?
      AND id<? AND id NOT IN (SELECT value FROM json_each(?)) AND text<>''
    ORDER BY id DESC LIMIT 20
  `).all(...pair, last, JSON.stringify(batch))
  const history = []
  const examples: string[] = []
  let remaining = 8000
  for (const row of rows) {
    const text = String(row.text)
    if (text.length > remaining) break
    remaining -= text.length
    const mine = row.sender === me
    const sample = mine ? authorship(String(row.client_id), text) : undefined
    if (sample) examples.push(text)
    history.push({ from: mine ? "我" : "对方", time: new Date(Number(row.time)).toISOString(), text, sample })
  }

  // Only aggregate features from older outgoing messages may leave the server.
  const samples = db.prepare(`
    SELECT client_id,text FROM messages WHERE min(sender,recipient)=? AND max(sender,recipient)=?
      AND id<? AND sender=? AND text<>'' ORDER BY id DESC LIMIT 60
  `).all(...pair, last, me).flatMap(row => {
    const text = String(row.text)
    return authorship(String(row.client_id), text) ? [text] : []
  })
  return { history: history.reverse(), style: habits(samples, examples) }
}
