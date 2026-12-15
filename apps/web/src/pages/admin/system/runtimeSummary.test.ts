import { describe, expect, it } from 'vitest'
import {
  LOG_SOURCES, LOG_SUMMARY_SOURCES, fmtUptime, fmtUptimeClock, isLogSource, parseLogLine,
  serviceProcessText, serviceStatus, summarizePorts, tailLines,
} from './runtimeSummary'

describe('系统配置侧栏：运行状态摘要', () => {
  it('服务进程徽标只依据 PM2 实际状态', () => {
    expect(serviceStatus({ status: 'online' })).toEqual({ label: '运行正常', tone: 'success' })
    expect(serviceStatus({ status: 'stopped' })).toEqual({ label: 'stopped', tone: 'warning' })
    expect(serviceStatus({ status: 'errored' })).toEqual({ label: 'errored', tone: 'destructive' })
    // 取不到进程信息时不推断为正常或异常。
    expect(serviceStatus(null)).toEqual({ label: '状态未知', tone: 'neutral' })
    expect(serviceStatus(undefined)).toEqual({ label: '状态未知', tone: 'neutral' })
    expect(serviceStatus({ status: '' })).toEqual({ label: '状态未知', tone: 'neutral' })
  })

  it('服务进程一行沿用 PM2 原始状态词与 PID，缺失时为空', () => {
    expect(serviceProcessText({ status: 'online', pid: 4321 })).toBe('online · PID 4321')
    expect(serviceProcessText({ status: 'online', pid: null })).toBe('online · PID —')
    expect(serviceProcessText({ status: 'stopped' })).toBe('stopped · PID —')
    expect(serviceProcessText(null)).toBeNull()
    expect(serviceProcessText({ pid: 4321 })).toBeNull()
  })

  it('侧栏运行时长精确到秒，缺失或非法返回 null', () => {
    expect(fmtUptimeClock(null)).toBeNull()
    expect(fmtUptimeClock(undefined)).toBeNull()
    expect(fmtUptimeClock(Number.NaN)).toBeNull()
    expect(fmtUptimeClock(-1)).toBeNull()
    expect(fmtUptimeClock(0)).toBe('00:00:00')
    expect(fmtUptimeClock(59)).toBe('00:00:59')
    expect(fmtUptimeClock(3661)).toBe('01:01:01')
    expect(fmtUptimeClock(12 * 86400 + 8 * 3600 + 42 * 60 + 16)).toBe('12 天 08:42:16')
    // 小数秒向下取整，不进位。
    expect(fmtUptimeClock(59.9)).toBe('00:00:59')
  })

  it('「运行与日志」页的粗粒度时长文案保持原规则', () => {
    expect(fmtUptime(null)).toBe('—')
    expect(fmtUptime(undefined)).toBe('—')
    expect(fmtUptime(0)).toBe('0 分')
    expect(fmtUptime(5 * 60 + 9)).toBe('5 分')
    expect(fmtUptime(3600 + 5 * 60)).toBe('1 小时 5 分')
    expect(fmtUptime(25 * 3600)).toBe('1 天 1 小时')
  })

  it('端口汇总：全部在听 / 全部未听 / 部分在听，端口按数值升序', () => {
    expect(summarizePorts({ '4181': true, '3111': true, '4182': true })).toEqual({
      label: '3111 / 4181 / 4182', listening: 3, total: 3, badge: { label: '均在听', tone: 'success' },
    })
    expect(summarizePorts({ '3111': false, '4080': false })?.badge).toEqual({ label: '均未听', tone: 'destructive' })
    const mixed = summarizePorts({ '3111': true, '4182': true, '4181': true, '4080': false, '4081': false, '4082': false })
    expect(mixed?.badge).toEqual({ label: '3 / 6 在听', tone: 'warning' })
    expect(mixed?.label).toBe('3111 / 4080 / 4081 / 4082 / 4181 / 4182')
  })

  it('端口汇总：没有探测结果时返回 null（界面显示空态）', () => {
    expect(summarizePorts({})).toBeNull()
    expect(summarizePorts(null)).toBeNull()
    expect(summarizePorts(undefined)).toBeNull()
  })
})

describe('系统配置侧栏：日志摘要', () => {
  it('摘要只使用既有日志源', () => {
    const ids = LOG_SOURCES.map(s => s.id)
    expect(ids).toEqual(['pm-out', 'pm-err', 'data', 'config-audit', 'tool-audit', 'admin-audit'])
    expect(LOG_SUMMARY_SOURCES.map(s => s.id)).toEqual(['admin-audit', 'data', 'pm-err'])
    for (const s of LOG_SUMMARY_SOURCES) expect(ids).toContain(s.id)
    expect(isLogSource('admin-audit')).toBe(true)
    expect(isLogSource('not-a-source')).toBe(false)
  })

  it('Python 风格日志行：拆出时间与级别，正文去掉前缀', () => {
    expect(parseLogLine('2026-12-08 09:30:00 - INFO - 调度任务已触发')).toEqual({ time: '09:30:00', level: 'info', text: '调度任务已触发' })
    expect(parseLogLine('2026-12-08 09:30:01 - WARNING - 重试一次')).toEqual({ time: '09:30:01', level: 'warn', text: '重试一次' })
    expect(parseLogLine('2026-12-08 09:30:02 - ERROR - 连接失败')).toEqual({ time: '09:30:02', level: 'error', text: '连接失败' })
  })

  it('TypeScript 进程日志行与 PM2 双重前缀：时间取第一个，标签保留在正文', () => {
    expect(parseLogLine('[2026-12-05 07:06:56] [调度] 任务已启用 next=07:00:00')).toEqual({ time: '07:06:56', level: 'other', text: '[调度] 任务已启用 next=07:00:00' })
    expect(parseLogLine('2026-12-05T07:06:56: [2026-12-05 07:06:56] [模块扫描] 清单已刷新')).toEqual({
      time: '07:06:56', level: 'other', text: '[模块扫描] 清单已刷新',
    })
    // 正文里紧跟空格的时刻不是时间戳前缀，不能被裁掉。
    expect(parseLogLine('09:00 - 10:30 值班时段')).toEqual({ time: '09:00', level: 'other', text: '10:30 值班时段' })
  })

  it('没有时间戳或级别的行原样返回', () => {
    expect(parseLogLine('(node:99820) ExperimentalWarning: SQLite is an experimental feature')).toEqual({
      time: null, level: 'other', text: '(node:99820) ExperimentalWarning: SQLite is an experimental feature',
    })
    expect(parseLogLine('=====')).toEqual({ time: null, level: 'other', text: '=====' })
    expect(parseLogLine('')).toEqual({ time: null, level: 'other', text: '' })
  })

  it('后台审计行：操作人 · 类别 · 动作 · 对象，被拒绝的记为告警级', () => {
    const ok = JSON.stringify({ ts: '2026-12-08 09:30:00', operator: 'admin', category: '本机执行', action: 'pm2 restart', target: 'smbot', scope: '本机 PM2 命令，exit 0', allowed: true })
    expect(parseLogLine(ok)).toEqual({ time: '09:30:00', level: 'info', text: 'admin · 本机执行 · pm2 restart · smbot' })
    const denied = JSON.stringify({ ts: '2026-12-08 09:31:00', operator: 'admin', category: '本机执行', action: 'pm2 stop', target: 'smbot', scope: '缺少显式确认被拒绝', allowed: false })
    expect(parseLogLine(denied)).toEqual({ time: '09:31:00', level: 'warn', text: 'admin · 本机执行 · pm2 stop · smbot' })
  })

  it('工具审计与配置审计行', () => {
    const tool = JSON.stringify({ ts: '2026-12-08 10:00:00', requester_id: 'u001', tool: 'session_start', allowed: true, detail: '' })
    expect(parseLogLine(tool)).toEqual({ time: '10:00:00', level: 'info', text: 'u001 · session_start' })
    const toolDenied = JSON.stringify({ ts: '2026-12-08 10:00:01', requester_id: 'u001', tool: 'group_recent_context', allowed: false, detail: 'x' })
    expect(parseLogLine(toolDenied)).toEqual({ time: '10:00:01', level: 'warn', text: 'u001 · group_recent_context（已拒绝）' })
    const cfg = JSON.stringify({ ts: '2026-12-08 10:02:00', event: 'config_reload', changes: { key_a: { old: 1, new: 2 }, key_b: { old: '', new: 'x' } } })
    expect(parseLogLine(cfg)).toEqual({ time: '10:02:00', level: 'info', text: 'config_reload · key_a, key_b' })
  })

  it('无法识别的 JSON 行按普通文本处理，不抛错', () => {
    expect(parseLogLine('{"foo":"bar"}')).toEqual({ time: null, level: 'other', text: '{"foo":"bar"}' })
    expect(parseLogLine('{not json')).toEqual({ time: null, level: 'other', text: '{not json' })
  })

  it('摘要取最后几行并保持文件顺序', () => {
    expect(tailLines([1, 2, 3, 4, 5], 2)).toEqual([4, 5])
    expect(tailLines([1, 2], 10)).toEqual([1, 2])
    expect(tailLines([1, 2], 0)).toEqual([])
  })
})
