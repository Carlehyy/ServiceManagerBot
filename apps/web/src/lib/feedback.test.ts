import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api'
import { BODY_TOO_LARGE_MESSAGE, feedbackErrorMessage } from './feedbackApi'
import {
  ACCEPTED_IMAGE_MIMES,
  CATEGORY_LABELS,
  DEFAULT_FEEDBACK_CATEGORY,
  DESCRIPTION_MAX,
  FEEDBACK_CATEGORIES,
  MAX_FEEDBACK_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_MB,
  STATUS_LABELS,
  acceptImageFiles,
  canAddImages,
  canSubmitFeedback,
  clampFeedbackPage,
  descriptionLength,
  descriptionProblem,
  feedbackAuthorName,
  feedbackPageCount,
  fileToBase64,
  formatFeedbackTime,
  imageProblemMessage,
  isFeedbackCategory,
  isFeedbackStatus,
  rejectionMessage,
  remainingImageSlots,
  statusBadgeVariant,
  previewBackView,
  previewHelpText,
  previewThumbnailKey,
  statusDetailBadgeVariant,
  validateImageFile,
} from './feedback'

/** 图片校验只认 type 与 size；这里用一个最小对象代替 File，就不需要浏览器环境。 */
const image = (type: string, size: number) => ({ type, size })

describe('意见反馈常量与文案', () => {
  it('分类与状态与后端枚举一致，顺序即界面顺序', () => {
    expect(FEEDBACK_CATEGORIES).toEqual(['issue', 'suggestion', 'other'])
    expect(CATEGORY_LABELS).toEqual({ issue: '问题', suggestion: '建议', other: '其他' })
    expect(STATUS_LABELS).toEqual({ pending: '待处理', resolved: '已处理' })
    expect(DEFAULT_FEEDBACK_CATEGORY).toBe('issue')
  })

  it('图片上限与后端一致：最多 6 张、单张 5 MB，只收 PNG / JPEG / WebP / GIF', () => {
    expect(MAX_FEEDBACK_IMAGES).toBe(6)
    expect(MAX_IMAGE_BYTES).toBe(5 * 1024 * 1024)
    expect(MAX_IMAGE_MB).toBe(5)
    expect(ACCEPTED_IMAGE_MIMES).toEqual(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
    expect(DESCRIPTION_MAX).toBe(2000)
  })

  it('取值判断只认登记过的枚举', () => {
    for (const value of FEEDBACK_CATEGORIES) expect(isFeedbackCategory(value)).toBe(true)
    for (const value of FEEDBACK_CATEGORIES) expect(isFeedbackStatus(value)).toBe(false)
    for (const value of ['pending', 'resolved']) expect(isFeedbackStatus(value)).toBe(true)
    for (const value of ['', 'ISSUE', 'bug', null, undefined, 1, {}]) {
      expect(isFeedbackCategory(value)).toBe(false)
      expect(isFeedbackStatus(value)).toBe(false)
    }
  })

  it('列表逐行重复的状态：待处理 warning-light、已处理 outline；详情单处结论用 success-light', () => {
    expect(statusBadgeVariant('pending')).toBe('warning-light')
    expect(statusBadgeVariant('resolved')).toBe('outline')
    // 管理员详情弹窗里状态只出现一次，按“单处的结果性提示”给色。
    expect(statusDetailBadgeVariant('pending')).toBe('warning-light')
    expect(statusDetailBadgeVariant('resolved')).toBe('success-light')
  })
})

describe('描述校验', () => {
  it('空串与纯空白不能提交', () => {
    expect(descriptionProblem('')).toBe('请描述问题或建议')
    expect(descriptionProblem('   ')).toBe('请描述问题或建议')
    expect(descriptionProblem('\n\n')).toBe('请描述问题或建议')
  })

  it('码点计数去首尾空白：emoji 算一个，换行算一个', () => {
    expect(descriptionLength('')).toBe(0)
    expect(descriptionLength('  ')).toBe(0)
    expect(descriptionLength(' abc ')).toBe(3)
    expect(descriptionLength('😀😀')).toBe(2)
    expect(descriptionLength('第一行\n第二行')).toBe(7)
  })

  it('按 Unicode 码点计长：2000 个 emoji 放行、2001 个拒绝，中文同理（首尾空白不计）', () => {
    expect(descriptionProblem('😀'.repeat(DESCRIPTION_MAX))).toBe('')
    expect(descriptionProblem('😀'.repeat(DESCRIPTION_MAX + 1))).toBe(`最多 ${DESCRIPTION_MAX} 个字`)
    expect(descriptionProblem(` ${'中文'.repeat(1000)} `)).toBe('')
    expect(descriptionProblem('中文'.repeat(1001))).toBe(`最多 ${DESCRIPTION_MAX} 个字`)
  })

  it('多行文本放行，其它控制字符与行/段分隔符拒绝', () => {
    expect(descriptionProblem('第一行\n第二行')).toBe('')
    expect(descriptionProblem('制表\t符')).toBe('描述不能包含控制字符')
    expect(descriptionProblem('控制\u0001字符')).toBe('描述不能包含控制字符')
    // 行/段分隔符在首尾会被 trim 吃掉，只有夹在正文里才拦。
    expect(descriptionProblem('段分隔\u2029在中间')).toBe('描述不能包含控制字符')
  })

  it('校验通过且不在提交中才允许提交', () => {
    expect(canSubmitFeedback({ description: '提交后页面白屏', busy: false })).toBe(true)
    expect(canSubmitFeedback({ description: '提交后页面白屏', busy: true })).toBe(false)
    expect(canSubmitFeedback({ description: '   ', busy: false })).toBe(false)
    expect(canSubmitFeedback({ description: '😀'.repeat(DESCRIPTION_MAX + 1), busy: false })).toBe(false)
  })
})

describe('截图数量与文件校验', () => {
  it('剩余名额从 6 递减，满 6 张后不再放行', () => {
    expect(remainingImageSlots(0)).toBe(6)
    expect(remainingImageSlots(5)).toBe(1)
    expect(remainingImageSlots(6)).toBe(0)
    expect(remainingImageSlots(9)).toBe(0)
    expect(canAddImages(5)).toBe(true)
    expect(canAddImages(6)).toBe(false)
    expect(canAddImages(0, 6)).toBe(true)
    expect(canAddImages(0, 7)).toBe(false)
    expect(canAddImages(1, 6)).toBe(false)
  })

  it('单张：类型、体积与数量三种拒绝原因各自可判，边界取等号', () => {
    expect(validateImageFile(image('image/png', 1024), 0)).toBeNull()
    expect(validateImageFile(image('image/jpeg', MAX_IMAGE_BYTES), 5)).toBeNull()
    expect(validateImageFile(image('image/webp', 1), 5)).toBeNull()
    expect(validateImageFile(image('image/gif', 1), 5)).toBeNull()
    expect(validateImageFile(image('image/svg+xml', 1024), 0)).toBe('unsupported_type')
    expect(validateImageFile(image('application/pdf', 1024), 0)).toBe('unsupported_type')
    expect(validateImageFile(image('', 1024), 0)).toBe('unsupported_type')
    expect(validateImageFile(image('image/png', MAX_IMAGE_BYTES + 1), 0)).toBe('image_too_large')
    // 满 6 张时先报数量：任何文件都放不下，不必再判断类型与体积。
    expect(validateImageFile(image('application/pdf', MAX_IMAGE_BYTES + 1), 6)).toBe('too_many_images')
  })

  it('一次 6 张全部接收，7 张只收前 6 张', () => {
    const six = Array.from({ length: 6 }, () => image('image/png', 1024))
    expect(acceptImageFiles(six, 0).accepted).toHaveLength(6)
    expect(acceptImageFiles(six, 0).rejected).toEqual([])
    const seven = Array.from({ length: 7 }, () => image('image/png', 1024))
    expect(acceptImageFiles(seven, 0).accepted).toHaveLength(6)
    expect(acceptImageFiles(seven, 0).rejected).toEqual(['too_many_images'])
    // 已有 4 张时只能再收 2 张，顺序不变。
    const marked = [image('image/png', 1), image('image/png', 2), image('image/png', 3)]
    expect(acceptImageFiles(marked, 4).accepted.map(file => file.size)).toEqual([1, 2])
    expect(acceptImageFiles(marked, 4).rejected).toEqual(['too_many_images'])
  })

  it('混合输入逐张给出原因，合法文件不受前后的非法文件影响', () => {
    const files = [image('application/pdf', 10), image('image/png', MAX_IMAGE_BYTES + 1), image('image/png', 10)]
    expect(acceptImageFiles(files, 0)).toEqual({
      accepted: [files[2]],
      rejected: ['unsupported_type', 'image_too_large'],
    })
    expect(acceptImageFiles([], 0)).toEqual({ accepted: [], rejected: [] })
  })

  it('提示文案说清上限；同类原因只说一次', () => {
    expect(imageProblemMessage('too_many_images')).toBe('最多添加 6 张截图')
    expect(imageProblemMessage('image_too_large')).toBe('单张截图不能超过 5 MB')
    expect(imageProblemMessage('unsupported_type')).toBe('只支持 PNG、JPEG、WebP、GIF 截图')
    expect(rejectionMessage(['too_many_images', 'too_many_images'])).toBe('最多添加 6 张截图')
    expect(rejectionMessage(['unsupported_type', 'too_many_images'])).toBe('只支持 PNG、JPEG、WebP、GIF 截图；最多添加 6 张截图')
    expect(rejectionMessage([])).toBe('')
  })
})

describe('时间、提交人与分页', () => {
  it('本地时间写成 YYYY-MM-DD HH:mm；无效时间戳原样返回', () => {
    const iso = '2026-12-17T03:04:05.678Z'
    const date = new Date(iso)
    const pad = (value: number) => String(value).padStart(2, '0')
    expect(formatFeedbackTime(iso)).toBe(
      `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`,
    )
    expect(formatFeedbackTime('2026-12-17')).toMatch(/^2026-12-17 \d{2}:\d{2}$/)
    expect(formatFeedbackTime('not-a-date')).toBe('not-a-date')
    expect(formatFeedbackTime('')).toBe('')
  })

  it('提交人优先显示名，空显示名回退工号', () => {
    expect(feedbackAuthorName({ username: 'wx100001', displayName: '张三' })).toBe('张三')
    expect(feedbackAuthorName({ username: 'wx100001', displayName: '  张三  ' })).toBe('张三')
    expect(feedbackAuthorName({ username: 'wx100001', displayName: '   ' })).toBe('wx100001')
    expect(feedbackAuthorName({ username: 'wx100001', displayName: null })).toBe('wx100001')
    expect(feedbackAuthorName({ username: 'wx100001' })).toBe('wx100001')
  })

  it('总页数至少 1 页；删除后当前页收敛到最后一页', () => {
    expect(feedbackPageCount(0, 20)).toBe(1)
    expect(feedbackPageCount(1, 20)).toBe(1)
    expect(feedbackPageCount(20, 20)).toBe(1)
    expect(feedbackPageCount(21, 20)).toBe(2)
    expect(clampFeedbackPage(3, 21, 20)).toBe(2)
    expect(clampFeedbackPage(1, 21, 20)).toBe(1)
    expect(clampFeedbackPage(0, 0, 20)).toBe(1)
    expect(clampFeedbackPage(5, 0, 20)).toBe(1)
  })
})

describe('文件转 base64', () => {
  it('编码结果不含 data URL 前缀，与接口约定的 images[].data 一致', async () => {
    expect(await fileToBase64(new Blob([new Uint8Array([1, 2, 3])]))).toBe('AQID')
    expect(await fileToBase64(new Blob([]))).toBe('')
    expect(await fileToBase64(new Blob(['hello']))).toBe('aGVsbG8=')
    // 分块拼接要能处理跨过 32 KB 的输入；每块的字节值不同，分块乱序会得到不同结果。
    const big = new Uint8Array(0x8000 + 4)
    for (let index = 0; index < big.length; index += 1) big[index] = index % 251
    const encoded = await fileToBase64(new Blob([big]))
    // 一次拼成一整串再编码，与实现里的分块方式不同，能查出分块顺序错。
    expect(encoded).toBe(btoa(Array.from(big, byte => String.fromCharCode(byte)).join('')))
    expect(encoded).toHaveLength(Math.ceil(big.length / 3) * 4)
  })
})

describe('接口错误文案归一', () => {
  it('已知 code 用固定文案，不直接回显服务端提示', () => {
    expect(feedbackErrorMessage(new ApiError('category 只能是 issue、suggestion、other', 400, 'invalid_category'), '提交失败')).toBe('请选择反馈类型')
    expect(feedbackErrorMessage(new ApiError('最多上传 6 张图片', 400, 'too_many_images'), '提交失败')).toBe('最多添加 6 张截图')
    expect(feedbackErrorMessage(new ApiError('单张图片不能超过 5 MB', 400, 'image_too_large'), '提交失败')).toBe('单张截图不能超过 5 MB')
    expect(feedbackErrorMessage(new ApiError('提交过于频繁，请 60 秒后再试', 429, 'rate_limited'), '提交失败')).toBe('提交过于频繁，请稍后再试')
    expect(feedbackErrorMessage(new ApiError('意见反馈存储暂时不可用，请稍后重试', 503, 'feedback_store_unavailable'), '提交失败')).toBe('意见反馈暂时不可用，请稍后再试')
  })

  it('未登记的 4xx 用服务端提示，5xx 与断网用兜底文案', () => {
    expect(feedbackErrorMessage(new ApiError('参数不合法', 400), '提交失败')).toBe('参数不合法')
    expect(feedbackErrorMessage(new ApiError('Internal Server Error', 500), '提交失败')).toBe('提交失败')
    expect(feedbackErrorMessage(new ApiError('', 404), '删除失败')).toBe('删除失败')
    expect(feedbackErrorMessage(new TypeError('Failed to fetch'), '提交失败')).toBe('提交失败')
    expect(feedbackErrorMessage(new Error('断网'), '提交失败')).toBe('断网')
    expect(feedbackErrorMessage('boom', '提交失败')).toBe('提交失败')
    expect(feedbackErrorMessage(null, '提交失败')).toBe('提交失败')
  })

  it('请求体过大只给中文结论：有 Fastify code 或只有 413 状态码时同一句话', () => {
    expect(BODY_TOO_LARGE_MESSAGE).toBe('提交内容过大，请减少截图数量或换更小的图片')
    expect(feedbackErrorMessage(new ApiError('Request body is too large', 413, 'FST_ERR_CTP_BODY_TOO_LARGE'), '提交失败')).toBe(BODY_TOO_LARGE_MESSAGE)
    // 错误体不是 JSON 时只剩状态码，同样不把英文原文透给用户。
    expect(feedbackErrorMessage(new ApiError('HTTP 413', 413), '提交失败')).toBe(BODY_TOO_LARGE_MESSAGE)
  })
})

describe('预览来源与返回', () => {
  it('历史预览回我的反馈，草稿预览回写反馈', () => {
    expect(previewBackView('history')).toBe('history')
    expect(previewBackView('draft')).toBe('compose')
  })
  it('来源缩略图键：历史带反馈 id，草稿用 draft 前缀', () => {
    expect(previewThumbnailKey('history', '6f1d4c38', 2)).toBe('6f1d4c38:2')
    expect(previewThumbnailKey('draft', null, 2)).toBe('draft:2')
  })
  it('说明文案区分两个返回去处', () => {
    expect(previewHelpText('history')).toContain('我的反馈')
    expect(previewHelpText('draft')).toContain('写反馈')
  })
})
