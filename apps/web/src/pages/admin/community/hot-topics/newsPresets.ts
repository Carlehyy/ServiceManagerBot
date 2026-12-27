import { requestId } from '../../../../lib/request-id'
import type { Source } from './NewsControls'

// The library only describes public subscriptions. Saving uses the same versioned settings as custom feeds.
function feed(group: string, name: string, about: string, url: string, interval = 120, owner = name) {
  return { group, name, about, url, interval, owner }
}

export const presets = [
  feed('国内开发社区', '稀土掘金', '开发实战、AI 编程与工程工具', 'https://juejin.cn/rss', 60),
  feed('国内开发社区', '博客园', '后端开发、架构与故障排查', 'https://feed.cnblogs.com/blog/sitehome/rss', 60),
  feed('国内开发社区', '开源中国', '开源项目动态与版本发布', 'https://www.oschina.net/news/rss', 60),
  feed('国内开发社区', '美团技术团队', '智能体、业务系统与工程实践', 'https://tech.meituan.com/atom.xml', 360, '美团'),
  feed('国内开发社区', '张鑫旭', '前端开发与浏览器兼容性', 'https://www.zhangxinxu.com/wordpress/feed/', 360),
  feed('国内开发社区', 'HelloGitHub', '开源项目月刊', 'https://hellogithub.com/rss', 1440),
  feed('中文科技与工具', '少数派', '效率工具与工作方法', 'https://sspai.com/feed', 180),
  feed('中文科技与工具', '小众软件', '桌面应用与实用工具', 'https://www.appinn.com/feed/', 180),
  feed('中文科技与工具', 'IT之家', '软件、硬件和行业动态', 'https://www.ithome.com/rss/', 60),
  feed('中文科技与工具', 'Solidot', '开源与科技资讯', 'https://www.solidot.org/index.rss'),
  feed('中文科技与工具', '雷峰网', '人工智能与企业技术', 'https://www.leiphone.com/feed'),
  feed(
    '国际开发与 AI',
    'GitHub Blog · AI & ML',
    'Copilot 和开发工作流',
    'https://github.blog/ai-and-ml/feed/',
    120,
    'GitHub',
  ),
  feed(
    '国际开发与 AI',
    'AWS Machine Learning Blog',
    '云服务与机器学习',
    'https://aws.amazon.com/blogs/machine-learning/feed/',
    120,
    'AWS',
  ),
  feed('国际开发与 AI', 'OpenAI News', '模型与产品发布', 'https://openai.com/news/rss.xml', 120, 'OpenAI'),
  feed('国际开发与 AI', 'Google DeepMind', '人工智能研究', 'https://deepmind.google/blog/rss.xml', 120, 'Google'),
  feed('国际开发与 AI', 'Simon Willison', '开发者工具与模型实践', 'https://simonwillison.net/atom/everything/'),
  feed('国际开发与 AI', 'The Decoder', 'AI 产业与研究动态', 'https://the-decoder.com/feed/', 60),
  feed(
    '国际开发与 AI',
    'The Verge · AI',
    '技术产品与行业观察',
    'https://www.theverge.com/rss/ai-artificial-intelligence/index.xml',
    60,
    'The Verge',
  ),
  feed('国际开发与 AI', 'Node Weekly', 'Node.js 社区周刊', 'https://nodeweekly.com/rss/', 720),
]

export function sourceKey(raw: string) {
  const url = new URL(raw)
  return url.origin + url.pathname.replace(/\/$/, '') + url.search
}

export function addPresets(existing: Source[], selected: string[], enabled: boolean) {
  const current = new Set(existing.map((s) => sourceKey(s.url)))
  const added: Source[] = []
  for (const { name, owner, url, interval } of presets) {
    if (!selected.includes(url) || current.has(sourceKey(url))) continue
    current.add(sourceKey(url))
    added.push({
      id: requestId(),
      name,
      owner,
      url,
      interval,
      enabled,
      limit: 3,
      internal: false,
      format: 'rss',
      mode: 'report',
      mapping: '',
    })
  }
  return [...existing, ...added]
}
