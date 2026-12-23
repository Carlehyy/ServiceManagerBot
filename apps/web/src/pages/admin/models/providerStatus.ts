import { presets, type Draft, type PublicProvider } from './catalog'

// Only use bundled marks. A user-supplied endpoint must never trigger a favicon request.
const marks = new Map(Object.entries({
  DeepSeek: 'deepseek', OpenAI: 'openai', Anthropic: 'anthropic', 通义千问: 'qwen',
  腾讯混元: 'hunyuan', Kimi: 'kimi', '智谱 GLM': 'zhipu', OpenRouter: 'openrouter',
  硅基流动: 'siliconcloud', Ollama: 'ollama', 'LM Studio': 'lmstudio',
  阿里云百炼: 'alibabacloud', 火山方舟: 'volcengine', '腾讯 TokenHub': 'tencent', MiniMax: 'minimax',
  'OpenAI 语音识别': 'openai', 'OpenAI 语音合成': 'openai',
  '小米 MiMo 语音识别': 'xiaomimimo', '小米 MiMo 语音合成': 'xiaomimimo',
  腾讯云语音识别: 'tencentcloud', 腾讯云语音合成: 'tencentcloud',
  Jev: 'jev', 'Microsoft Decision': 'microsoft', Laya: 'laya',
  Tavily: 'tavily', 'Brave Search': 'brave', 'DeepSeek Search': 'deepseek',
  'Google Search': 'google', 元宝搜索: 'yuanbao',
}))

// Legacy records have no preset reference. Shared endpoints need a second signal.
export function presetOf(p: Draft) {
  const options = presets[p.kind]
  if (p.presetName) return options.find(option => option.name === p.presetName)
  const named = options.find(option => option.name.toLowerCase() === p.name.toLowerCase())
  if (named) return named
  if (p.kind === 'search') return options.find(option => option.models[0].name === p.models[0]?.name)
  const endpoint = p.endpoint.replace(/\/+$/, '')
  const matches = options.filter(option => option.endpoint === endpoint)
  if (matches.length === 1) return matches[0]
  return matches.find(option => p.models.some(m => p.kind === 'voice'
    ? p.models.length === 1 && m.slot === option.models[0].slot
    : m.name === option.models[0].name))
}

export function logoOf(p: Draft) {
  const mark = marks.get(presetOf(p)?.name ?? '')
  if (mark) return '/provider-logos/' + mark + (mark === 'jev' || mark === 'laya' ? '.png' : '.svg')
}

export function configurationStatus(p?: PublicProvider) {
  if (!p) return '未配置'
  if (!p.enabled) return '已停用'
  if (!p.models.some(m => m.enabled !== false)) return '模型均已停用'
  const preset = presetOf(p)
  if (preset?.endpoint.startsWith('https:') && !p.hasKey) return '未填密钥'
  if (p.kind === 'search' && p.models[0].name === 'google' && !p.hasEngineId) return '缺少引擎 ID'
  return '已配置'
}
