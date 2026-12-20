import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api'
import {
  formatBytes, formatPostTime, isApiError, isPostNotFound, isRevisionConflict, mediaCountsText, postBadge, postDateTime, postErrorMessage,
  postSaveStateText,
} from './postFormat'

describe('帖子时间', () => {
  // 本地时间 2026-12-20 10:30。
  const now = new Date(2026, 11, 20, 10, 30)

  it('今天与昨天带时刻，同年只写月日，跨年补年份；无效时间显示占位符', () => {
    expect(formatPostTime(new Date(2026, 11, 20, 9, 5).toISOString(), now)).toBe('今天 09:05')
    expect(formatPostTime(new Date(2026, 11, 19, 23, 59).toISOString(), now)).toBe('昨天 23:59')
    expect(formatPostTime(new Date(2026, 0, 2, 8, 0).toISOString(), now)).toBe('1月2日')
    expect(formatPostTime(new Date(2025, 11, 19, 8, 0).toISOString(), now)).toBe('2025年12月19日')
    for (const bad of [null, undefined, '', 'not-a-date']) expect(formatPostTime(bad, now)).toBe('—')
  })

  it('机器可读的时间：有效时给出 ISO 字符串，无效时为 undefined', () => {
    expect(postDateTime('2026-12-20T01:00:00.000Z')).toBe('2026-12-20T01:00:00.000Z')
    expect(postDateTime(null)).toBeUndefined()
    expect(postDateTime('nope')).toBeUndefined()
  })
})

describe('帖子状态徽章', () => {
  it('已发布与草稿是中性徽章；已下线、有修改未发布需要被看见', () => {
    expect(postBadge('published', false)).toEqual({ label: '已发布', variant: 'outline' })
    expect(postBadge('draft', false)).toEqual({ label: '草稿', variant: 'outline' })
    expect(postBadge('unpublished', false)).toEqual({ label: '已下线', variant: 'warning-light' })
    expect(postBadge('published', true)).toEqual({ label: '有修改未发布', variant: 'warning-light' })
  })
})

describe('文案', () => {
  it('媒体计数：有哪类写哪类，没有媒体时为空', () => {
    expect(mediaCountsText({ image: 3, audio: 0, video: 1 })).toBe('3 图 · 1 视频')
    expect(mediaCountsText({ image: 0, audio: 2, video: 0 })).toBe('2 音频')
    expect(mediaCountsText({ image: 0, audio: 0, video: 0 })).toBe('')
  })

  it('保存状态：自动保存的时刻只写到分钟', () => {
    expect(postSaveStateText('saving', null)).toBe('正在保存…')
    expect(postSaveStateText('error', null)).toBe('保存失败')
    expect(postSaveStateText('conflict', null)).toBe('有未保存的修改')
    expect(postSaveStateText('saved', null)).toBe('已自动保存')
    expect(postSaveStateText('saved', new Date(2026, 11, 20, 9, 7))).toBe('已自动保存 09:07')
  })

  it('文件大小：B、KB、MB，100 MB 以上取整', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB')
    expect(formatBytes(1536 * 1024 * 1024)).toBe('1536 MB')
  })
})

describe('失败原因的分流', () => {
  it('接口给的文案直接用（空文案才用兜底）；网络问题与中断各有说法', () => {
    expect(postErrorMessage(new ApiError('操作过于频繁，请稍后再试', 429, 'rate_limited'), '兜底')).toBe('操作过于频繁，请稍后再试')
    expect(postErrorMessage(new ApiError('  ', 500), '兜底')).toBe('兜底')
    expect(postErrorMessage(new DOMException('Aborted', 'AbortError'), '兜底')).toBe('兜底')
    expect(postErrorMessage(new TypeError('Failed to fetch'), '兜底')).toBe('网络连接失败，请检查网络后重试')
    expect(postErrorMessage(new Error('别的'), '兜底')).toBe('兜底')
    expect(postErrorMessage('字符串', '兜底')).toBe('兜底')
  })

  it('版本冲突与帖子不存在按状态码加业务 code 判断', () => {
    expect(isRevisionConflict(new ApiError('x', 409, 'revision_conflict'))).toBe(true)
    expect(isRevisionConflict(new ApiError('x', 409, 'not_published'))).toBe(false)
    expect(isRevisionConflict(new ApiError('x', 500, 'revision_conflict'))).toBe(false)
    expect(isRevisionConflict('revision_conflict')).toBe(false)
    expect(isApiError(new ApiError('x', 500))).toBe(true)
    expect(isApiError(new Error('x'))).toBe(false)

    expect(isPostNotFound(new ApiError('x', 404))).toBe(true)
    expect(isPostNotFound(new ApiError('x', 403))).toBe(false)
    expect(isPostNotFound(null)).toBe(false)
  })
})
