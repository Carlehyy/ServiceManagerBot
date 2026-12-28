import { modelLabel, type ModelChoice } from './digitalEmployeeApi'

export function modelGroups(ids: string[], choices?: ModelChoice[]) {
  const groups = new Map<string, string[]>()
  for (const [index, id] of ids.entries()) {
    const provider = choices?.[index]?.provider ?? ''
    const list = groups.get(provider)
    if (list) list.push(id)
    else groups.set(provider, [id])
  }
  return groups
}

export function choiceLabel(id: string, provider?: string, includeProvider = true) {
  if (!provider) return modelLabel(id)
  const prefix = [provider + '::', provider + '\\'].find(value => id.startsWith(value))
  const name = modelLabel(prefix ? id.slice(prefix.length) : id)
  return includeProvider ? provider + ' / ' + name : name
}
