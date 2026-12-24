import { TurnError, type Extensions, type Provider, type Scope, type Skill } from "./registry.js"

type Extension = NonNullable<Extensions["providers"]>[number]
const reserved = new Set(["projects", "memory", "local", "history"])

export function memberSkills(extensions: Extensions, id: number, personal?: string): Skill[] {
  const list = extensions.skills?.(id) ?? []
  return personal ? [...list, { name: "个人技能", version: "1", tools: [], instructions: personal }] : list
}

// Extensions are registered by the host. No model- or browser-supplied endpoint,
// process command or member identifier is accepted.
async function open(extension: Extension, scope: Scope) {
  if (reserved.has(extension.id)) throw Error("reserved_provider")
  const signal = AbortSignal.any([scope.signal, AbortSignal.timeout(10000)])
  const pending = extension.connect({
    ...scope,
    check() {
      scope.check()
      if (!extension.available(scope.memberId)) throw new TurnError("工具授权已变化。")
    },
  })
  let cancel!: () => void
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(new TurnError("工具连接超时。"))
    signal.addEventListener("abort", cancel, { once: true })
  })
  try {
    const provider = await Promise.race([pending, aborted])
    if (provider.id !== extension.id) throw Error("provider_mismatch")
    return { ...provider, allowed: (key: string) => extension.available(scope.memberId) && provider.allowed(key) }
  } catch (e) {
    void pending.then((provider) => provider.close?.()).catch(() => {})
    throw e
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

export async function connectExtensions(extensions: Extensions, scope: Scope, providers: Provider[], only?: string) {
  for (const extension of extensions.providers ?? []) {
    if (only && only !== extension.id) continue
    scope.check()
    try {
      if (extension.available(scope.memberId)) providers.push(await open(extension, scope))
    } catch {
      scope.check()
      if (only) throw new TurnError("工具暂不可用，未提交变更。")
      // An unavailable optional connection must not prevent other tools or chat.
    }
  }
}
