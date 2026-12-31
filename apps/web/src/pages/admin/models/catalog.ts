import { AudioLines, BrainCircuit, Images, MessageSquare, Search, Workflow } from 'lucide-react'
import type { Change, Kind, Model, PublicProvider } from '../../../../../smbot/src/model-config/contract'
export type { Change, Kind, Model, PublicProvider, Snapshot } from '../../../../../smbot/src/model-config/contract'

export { DEFAULT_CONTEXT, DEFAULT_OUTPUT, budgetError, thinkingError } from '../../../../../smbot/src/model-config/parameters'

export type Draft = Extract<Change, { action: 'save' }>['provider']
export const categories = {
  chat: { label: '对话模型', icon: MessageSquare, description: '上下文窗口和最大输出以 Token 为单位，思考深度取决于模型支持。' },
  embedding: { label: '向量模型', icon: Workflow, description: '配置文本向量化服务，可为每个模型指定输出维度。' },
  generation: { label: '生成模型', icon: Images, description: '分别选择图片、视频和 3D 生成模型。' },
  voice: { label: '语音模型', icon: AudioLines, description: '分别配置语音识别与语音合成服务。' },
  decision: { label: '决策模型', icon: BrainCircuit, description: '选择决策服务，设置判断阈值和最少工具数。' },
  search: { label: '搜索引擎', icon: Search, description: '配置搜索服务的接口与凭据，选择首选引擎。' },
}
export const slotNames = {
  chat: '对话',
  embedding: '向量',
  image: '图片',
  video: '视频',
  '3d': '3D',
  stt: '语音识别',
  tts: '语音合成',
  decision: '决策',
  search: '搜索',
}
export const kinds = Object.keys(categories) as Kind[]
export const protocols = { openai: 'OpenAI 兼容', anthropic: 'Anthropic', ollama: 'Ollama', native: '服务商原生' }
export const switches = { generation: ['image', 'video', '3d'], voice: ['stt', 'tts'] } as const
export const reasoning = { auto: '自动', off: '关闭', low: '低', medium: '中', high: '高' }
export function model(slot: Model['slot'], name = ''): Model {
  return { slot, name, preferred: false }
}
export function blank(kind: Kind): Draft {
  const slot = kind === 'generation' ? 'image' : kind === 'voice' ? 'stt' : kind
  return {
    kind,
    enabled: true,
    name: '',
    endpoint: '',
    protocol: kind === 'chat' || kind === 'embedding' ? 'openai' : 'native',
    models: [model(slot, kind === 'search' ? 'custom' : '')],
    ...(kind === 'decision' ? { threshold: 0.6, minTools: 8, scope: { skills: true, tools: false, team: true } } : {}),
  }
}
export function editable({ hasKey, hasEngineId, registrationOnly, ...p }: PublicProvider): Draft {
  return p
}
const ai = 'https://api.openai.com/v1'
const dash = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const ollama = 'http://127.0.0.1:11434/v1'
const decisions = 'https://openrouter.ai/api/alpha/decisions'
function preset(
  kind: Kind,
  name: string,
  endpoint: string,
  ids: string[],
  protocol: Draft['protocol'] = 'openai',
  slot?: Model['slot'],
): Draft {
  const base = blank(kind)
  return { ...base, name, presetName: name, endpoint, protocol, models: ids.map((id) => model(slot ?? base.models[0].slot, id)) }
}
function engine(name: string, id: string, endpoint: string) {
  return preset('search', name, endpoint, [id], 'native')
}
export const presets: Record<Kind, Draft[]> = {
  chat: [
    preset('chat', 'DeepSeek', 'https://api.deepseek.com', ['deepseek-chat', 'deepseek-reasoner']),
    preset('chat', 'OpenAI', ai, ['gpt-4o-mini', 'gpt-4o']),
    preset('chat', 'Anthropic', 'https://api.anthropic.com/v1', ['claude-sonnet-4-5'], 'anthropic'),
    preset('chat', '通义千问', dash, ['qwen-plus', 'qwen-flash']),
    preset('chat', '腾讯混元', 'https://api.hunyuan.cloud.tencent.com/v1', ['hunyuan-turbo']),
    preset('chat', 'Kimi', 'https://api.moonshot.cn/v1', ['kimi-k2-0711-preview']),
    preset('chat', '智谱 GLM', 'https://open.bigmodel.cn/api/paas/v4', ['glm-4-plus']),
    preset('chat', 'OpenRouter', 'https://openrouter.ai/api/v1', ['openai/gpt-4o-mini']),
    preset('chat', '硅基流动', 'https://api.siliconflow.cn/v1', ['Qwen/Qwen3-8B']),
    preset('chat', 'Ollama', ollama, ['qwen3:8b'], 'ollama'),
    preset('chat', 'LM Studio', 'http://127.0.0.1:1234/v1', ['']),
  ],
  embedding: [
    preset('embedding', 'OpenAI', ai, ['text-embedding-3-small', 'text-embedding-3-large']),
    preset('embedding', '通义千问', dash, ['text-embedding-v3']),
    preset('embedding', '硅基流动', 'https://api.siliconflow.cn/v1', ['BAAI/bge-m3']),
    preset('embedding', 'Ollama', ollama, ['nomic-embed-text'], 'ollama'),
  ],
  generation: [
    preset('generation', 'OpenAI', ai, ['gpt-image-1']),
    preset('generation', '阿里云百炼', 'https://dashscope.aliyuncs.com/api/v1', ['wan2.7-image'], 'native'),
    preset(
      'generation',
      '火山方舟',
      'https://ark.cn-beijing.volces.com/api/v3',
      ['doubao-seedance-2-0-mini-260615'],
      'native',
      'video',
    ),
    preset('generation', '腾讯 TokenHub', 'https://tokenhub.tencentmaas.com/v1', ['hy-3d-3.6'], 'native', '3d'),
    preset('generation', 'MiniMax', 'https://api.minimax.cn', ['image-01'], 'native'),
  ],
  voice: [
    preset('voice', 'OpenAI 语音识别', ai, ['whisper-1']),
    preset('voice', 'OpenAI 语音合成', ai, ['tts-1'], 'openai', 'tts'),
    preset('voice', '小米 MiMo 语音识别', 'https://api.xiaomimimo.com/v1', ['mimo-v2.5-asr'], 'native'),
    preset('voice', '小米 MiMo 语音合成', 'https://api.xiaomimimo.com/v1', ['mimo-v2.5-tts'], 'native', 'tts'),
    preset('voice', '腾讯云语音识别', 'https://asr.tencentcloudapi.com', ['16k_zh'], 'native'),
    preset('voice', '腾讯云语音合成', 'https://tts.tencentcloudapi.com', [''], 'native', 'tts'),
  ],
  decision: [
    preset('decision', 'Jev', decisions, ['typesafe/jev-1.13'], 'native'),
    preset('decision', 'Microsoft Decision', decisions, ['microsoft/microsoft-decision-1'], 'native'),
    preset('decision', 'Laya', 'http://127.0.0.1:8000/v1/systemone', ['auto'], 'native'),
  ],
  search: [
    engine('Tavily', 'tavily', 'https://api.tavily.com/search'),
    engine('Brave Search', 'brave', 'https://api.search.brave.com/res/v1/web/search'),
    engine('DeepSeek Search', 'deepseek', 'https://api.deepseek.com'),
    engine('Google Search', 'google', 'https://www.googleapis.com/customsearch/v1'),
    { ...engine('Kimi', 'kimi', 'https://api.moonshot.cn/v1'), region: 'cn' },
    engine('元宝搜索', 'yuanbao', 'https://wsa.tencentcloudapi.com'),
  ],
}
