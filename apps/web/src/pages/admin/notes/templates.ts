import type { ExcalidrawElementSkeleton } from '@excalidraw/excalidraw/data/transform'
import type { PostDoc, PostBlock } from '../community/best-practices/postDoc'
import { noteKinds, type TemplateId } from '../../../../../smbot/src/admin/note-contract'

export { noteKinds, type TemplateId }
export type { NoteRow, NoteKind, ShapePreview } from '../../../../../smbot/src/admin/note-contract'

export const categories = [
  ['全部模板', '所有白板与文档', 'violet'],
  ['头脑风暴', '收集灵感，整理想法', 'orange'],
  ['会议与研讨', '会议议程与纪要', 'blue'],
  ['敏捷与复盘', '迭代计划与回顾', 'green'],
  ['调研与设计', '访谈与用户体验', 'rose'],
  ['策略与规划', '项目简报与路线图', 'violet'],
  ['流程绘制', '步骤、判断与分支', 'teal'],
] as const

export const templates: Record<TemplateId, [number, string, string]> = {
  'blank-board': [0, '空白白板', '从一张空白画布开始，自由绘制和连接想法'],
  'blank-doc': [0, '空白文档', '从一页空白开始，随手记下想法'],
  brainstorm: [1, '便签墙', '把想法写在便签上，再按主题归类'],
  'mind-map': [1, '思维导图', '从一个中心主题出发，展开分支和细节'],
  'workshop-agenda': [2, '工作坊议程', '安排每个环节的时长、主题和预期成果'],
  retrospective: [3, '团队复盘', '整理亮点、改进机会和接下来的行动'],
  kanban: [3, '任务看板', '在待办、进行中和已完成之间移动任务'],
  'user-journey': [4, '用户旅程图', '跟随用户的每一步，梳理行为、感受和痛点'],
  flowchart: [6, '流程图', '用步骤、判断和分支描述一个流程'],
  'product-roadmap': [5, '产品路线图', '按阶段规划近期交付、下一步和长期目标'],
  'meeting-notes': [2, '会议纪要', '记录议题、讨论要点、决定和后续行动'],
  'product-brief': [5, '项目简报', '明确项目背景、目标、范围和衡量标准'],
  'research-synthesis': [4, '调研总结', '将访谈整理成发现、原话和后续计划'],
  'retro-summary': [3, '复盘总结', '回顾成果、经验和下一轮改进计划'],
}

function paragraph(text: string): PostBlock {
  return { type: 'paragraph', content: [{ type: 'text', text }] }
}

function heading(text: string, level: 2 | 3 = 2): PostBlock {
  return { type: 'heading', attrs: { level }, content: [{ type: 'text', text }] }
}

function point(text: string): PostBlock {
  return { type: 'bulletList', content: [{ type: 'listItem', content: [paragraph(text)] }] }
}

function task(text: string): PostBlock {
  return { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [paragraph(text)] }] }
}

const sections = {
  'blank-doc': () => [],
  'meeting-notes': () => [
    paragraph('记录会议时间、参会人和本次讨论使用的白板。'),
    heading('议程'),
    point('按讨论顺序列出议题，每项一行。'),
    heading('讨论要点'),
    paragraph('按议题记录主要观点和分歧。'),
    heading('会议决定'),
    point('写下决定和决策人。'),
    heading('后续行动'),
    task('写下行动、负责人和截止时间。'),
  ],
  'product-brief': () => [
    paragraph('用一两句话介绍项目和负责人。'),
    heading('问题'),
    paragraph('谁遇到了什么问题？这个问题带来了哪些影响？'),
    heading('目标'),
    point('列出一个可以衡量的目标和期望值。'),
    heading('范围'),
    heading('本期包含', 3),
    point('列出首版要交付的内容。'),
    heading('本期不包含', 3),
    point('列出留到后续版本的内容。'),
    heading('衡量标准'),
    {
      type: 'table',
      content: [
        ['指标', '目标值', '衡量方法'],
        ['要衡量的内容', '期望达到的结果', '数据来源和统计周期'],
      ].map((row, i) => ({
        type: 'tableRow',
        content: row.map((text) => ({ type: i === 0 ? 'tableHeader' : 'tableCell', content: [paragraph(text)] })),
      })),
    },
    heading('时间安排'),
    paragraph('从首次交付到正式上线，列出关键日期。'),
    heading('风险'),
    point('哪些情况会影响交付？如何及早发现？'),
  ],
  'research-synthesis': () => [
    paragraph('记录调研主题、参与对象、时间和整理发现所用的白板。'),
    heading('调研问题'),
    point('这次希望了解什么？'),
    heading('方法'),
    paragraph('说明访谈场次、参与人数和调研方式。'),
    heading('关键发现'),
    point('写下一项发现，以及提到它的参与者人数。'),
    heading('用户原话'),
    { type: 'blockquote', content: [paragraph('引用一位参与者的原话。')] },
    heading('下一步'),
    task('写下后续行动和负责人。'),
  ],
  'retro-summary': () => [
    paragraph('记录本次迭代或项目、起止日期、参与人和复盘使用的白板。'),
    heading('做得好的地方'),
    point('写下一件值得继续做的事。'),
    heading('需要改进的地方'),
    point('写下一件拖慢团队进度的事。'),
    heading('行动项'),
    task('写下行动、负责人和截止时间。'),
  ],
} satisfies Record<
  { [K in TemplateId]: (typeof noteKinds)[K] extends 'doc' ? K : never }[TemplateId],
  () => PostBlock[]
>

export function documentSeed(id: TemplateId): PostDoc {
  if (!Object.hasOwn(sections, id)) throw new Error('文档模板无效')
  return { type: 'doc', content: [...sections[id as keyof typeof sections](), { type: 'paragraph' }] }
}

// 这些是白板文件的图形颜色，随用户编辑保存，不随平台皮肤变化。
const ink = '#1e1e1e'
const white = '#ffffff'
const yellow = '#fef08a'
const lavender = '#ddd6fe'
const blue = '#c2dbff'
const pink = '#f9cccc'
const green = '#c6f6d1'

export const cardWidth = 240
export const cardHeight = 76
const gap = 16
const column = cardWidth + gap
const row = cardHeight + gap

function card(
  text: string,
  x: number,
  y: number,
  fill: string,
  width = cardWidth,
  height = cardHeight,
  type: 'rectangle' | 'diamond' = 'rectangle',
) {
  return {
    type,
    x,
    y,
    width,
    height,
    backgroundColor: fill,
    strokeColor: fill === white ? ink : 'transparent',
    fillStyle: 'solid',
    roughness: fill === white ? 1 : 0,
    strokeWidth: 2,
    roundness: { type: 3 },
    label: { text, fontSize: type === 'diamond' ? 18 : 20, fontFamily: 2, strokeColor: ink },
  } satisfies ExcalidrawElementSkeleton
}

export function stickyNote(x: number, y: number) {
  return card('新便签', x - cardWidth / 2, y - cardHeight / 2, yellow)
}

export function boardSeed(id: TemplateId) {
  const shapes: ExcalidrawElementSkeleton[] = []
  function box(...args: Parameters<typeof card>) {
    const key = 'box' + shapes.length
    shapes.push({ ...card(...args), id: key })
    return key
  }
  function connect(
    start: string,
    end: string,
    x: number,
    y: number,
    dx: number,
    dy: number,
    text?: string,
    bend = false,
  ) {
    shapes.push({
      id: 'link' + shapes.length,
      type: 'arrow',
      x,
      y,
      start: { id: start },
      end: { id: end },
      points: bend
        ? [
            [0, 0],
            [dx, 0],
            [dx, dy],
          ]
        : [
            [0, 0],
            [dx, dy],
          ],
      strokeColor: ink,
      strokeWidth: 2,
      roughness: 1,
      ...(text ? { label: { text, fontSize: 18, fontFamily: 2, strokeColor: ink } } : {}),
    })
  }
  function frame(width: number, height: number) {
    shapes.push({
      type: 'frame',
      id: 'frame',
      name: templates[id][1],
      x: -40,
      y: -40,
      width,
      height,
      children: shapes.map((s) => s.id!),
    })
  }
  switch (id) {
    case 'blank-board':
      frame(800, 450)
      break
    case 'brainstorm': {
      const ideas = [
        '我们可以如何解决？',
        '快速见效的办法',
        '大胆尝试',
        '跳出常规的点子',
        '借鉴其他团队的做法',
        '解决一个痛点',
      ]
      ideas.forEach((s, i) => box(s, (i % 3) * column, Math.floor(i / 3) * row, i ? yellow : lavender))
      frame(832, 248)
      break
    }
    case 'mind-map': {
      const root = box('中心主题', 320, 160, white, 240, 80)
      connect(root, box('为什么重要', 320, 0, yellow, 240, 80), 440, 154, 0, -68)
      connect(root, box('面向谁', 0, 160, yellow, 240, 80), 314, 200, -68, 0)
      connect(root, box('先尝试什么', 640, 160, yellow, 240, 80), 566, 200, 68, 0)
      connect(root, box('需要留意的风险', 320, 320, yellow, 240, 80), 440, 246, 0, 68)
      break
    }
    case 'workshop-agenda': {
      const agenda = ['热身\n10 分钟', '介绍背景\n15 分钟', '征集想法\n25 分钟', '投票与决策\n15 分钟', '总结\n5 分钟']
      agenda.forEach((s, i) => box(s, 0, i * row, blue))
      box('目标\n确定下一步行动', column, 0, green)
      frame(576, 524)
      break
    }
    case 'retrospective':
    case 'kanban':
    case 'product-roadmap': {
      const columns = {
        retrospective: [
          ['做得好的', blue, '哪些做法有帮助', '值得继续的做法'],
          ['待改进的', pink, '什么拖慢了进度', '需要改变什么'],
          ['下一步行动', green, '行动和负责人', '下次跟进时间'],
        ],
        kanban: [
          ['待办', green, '下一项任务', '待领取的任务'],
          ['进行中', green, '正在做的事'],
          ['已完成', green, '已完成的任务'],
        ],
        'product-roadmap': [
          ['当前', green, '已承诺的工作', '第二优先级'],
          ['接下来', yellow, '接下来的计划', '需要调研的内容'],
          ['以后', lavender, '值得探索的方向', '长期投入的机会'],
        ],
      }[id]
      const roadmap = id === 'product-roadmap'
      let previous = ''
      columns.forEach(([label, color, ...cards], i) => {
        const x = i * (roadmap ? 320 : column)
        const header = box(label, x, 0, white)
        if (roadmap && previous) connect(previous, header, x - 74, 38, 68, 0)
        cards.forEach((text, j) => box(text, x, (j + 1) * row, color))
        previous = header
      })
      frame(roadmap ? 960 : 832, 340)
      break
    }
    case 'user-journey': {
      let previous = ''
      const stages = ['发现', '初次使用', '日常使用', '续约']
      stages.forEach((stage, i) => {
        const x = i * column
        const header = box(stage, x + 60, 0, white, 120, 56)
        if (previous) connect(previous, header, x - 70, 28, 124, 0)
        box('用户做了什么', x, 72, blue)
        box('用户怎么想', x, 72 + row, yellow)
        box('用户遇到的困难', x, 72 + 2 * row, pink)
        previous = header
      })
      frame(1088, 412)
      break
    }
    case 'flowchart': {
      const start = box('开始', 0, 28, white, 120, 56)
      const first = box('第一步', 214, 28, white, 120, 56)
      const decision = box('是否\n通过？', 430, 0, white, 144, 112, 'diamond')
      const next = box('下一步', 672, 28, white, 120, 56)
      const end = box('结束', 884, 28, white, 120, 56)
      const fix = box('修正问题', 442, 208, white, 120, 56)
      connect(start, first, 126, 56, 82, 0)
      connect(first, decision, 340, 56, 84, 0)
      connect(decision, next, 580, 56, 86, 0, '是')
      connect(next, end, 798, 56, 80, 0)
      connect(decision, fix, 502, 118, 0, 84, '否')
      connect(fix, next, 568, 236, 164, -146, undefined, true)
      frame(1084, 348)
      break
    }
    default:
      throw new Error('白板模板无效')
  }
  return shapes
}
