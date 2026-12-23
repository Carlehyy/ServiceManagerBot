import { describe, expect, it } from 'vitest'
import { presets, type Draft, type PublicProvider } from './catalog'
import { configurationStatus, logoOf, presetOf } from './providerStatus'

function saved(draft: Draft, fields: Partial<PublicProvider> = {}): PublicProvider {
  return { ...draft, id: 'personal', hasKey: false, hasEngineId: false, ...fields }
}

describe('模型厂商与配置状态', () => {
  it('每个预设都有本地图标，自定义名称和地址不会成为图标地址', () => {
    for (const p of Object.values(presets).flat()) expect(logoOf(p)).toMatch(/^\/provider-logos\/[a-z]+\.(png|svg)$/)
    const custom = saved(presets.chat[0], { presetName: undefined, name: 'constructor', endpoint: 'https://example.invalid' })
    expect(logoOf(custom)).toBeUndefined()
    expect(logoOf({ ...custom, presetName: '../test' })).toBeUndefined()
  })
  it('改名和改地址后保留厂商，旧记录按地址、模型和语音方向辨认', () => {
    const renamed = { name: '私有服务', endpoint: 'https://example.invalid' }
    expect(presetOf(saved(presets.chat[0], renamed))?.name).toBe('DeepSeek')
    for (const p of [...presets.voice, ...presets.decision]) {
      expect(presetOf(saved(p, { name: '旧配置', presetName: undefined }))?.name).toBe(p.name)
    }
    expect(presetOf(saved(presets.decision[0], { name: '其他', presetName: undefined, models: [] }))).toBeUndefined()
  })
  it('区分未保存、缺少凭据、停用以及全部模型被关闭，允许本地免密', () => {
    const cloud = saved(presets.chat[0])
    expect(configurationStatus()).toBe('未配置')
    expect(configurationStatus(cloud)).toBe('未填密钥')
    expect(configurationStatus({ ...cloud, enabled: false })).toBe('已停用')
    expect(configurationStatus({ ...cloud, hasKey: true })).toBe('已配置')
    expect(configurationStatus({ ...cloud, models: cloud.models.map(m => ({ ...m, enabled: false })) })).toBe('模型均已停用')
    expect(configurationStatus(saved(presets.chat.find(p => p.name === 'Ollama')!))).toBe('已配置')
    const google = saved(presets.search.find(p => p.name === 'Google Search')!, { hasKey: true })
    expect(configurationStatus(google)).toBe('缺少引擎 ID')
    expect(configurationStatus({ ...google, hasEngineId: true })).toBe('已配置')
  })
})
