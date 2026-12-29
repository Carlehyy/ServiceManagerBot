import { projectTasks, type Project, type ProjectMember, type Row } from '../model'

export function chatAddress(peer?: string) {
  return peer ? '#members/' + encodeURIComponent(peer) : '#members'
}

export function chatPeer(hash: string) {
  if (!hash.startsWith('#members/')) return ''
  try {
    const name = decodeURIComponent(hash.slice(9))
    return name.length <= 128 && !/\p{Cc}/u.test(name) ? name : ''
  } catch { return '' }
}

// Mirror the project's access rule: assigned leaves include completed work, never cancelled or split parents.
export function participants(p: Project) {
  const members = new Map<string, ProjectMember>()
  if (p.owner.username) members.set(p.owner.username, p.owner)
  for (const t of p.tasks) {
    if (!t.cancelled && !t.group && t.assignee.username) members.set(t.assignee.username, t.assignee)
  }
  return members
}

export function sharedWork(projects: Project[], peer: string) {
  const shared = projects.filter(p => participants(p).has(peer))
  const tasks = new Map<string, Row>()
  for (const project of shared) {
    for (const t of projectTasks(project)) if (!t.cancelled) tasks.set(t.id, { ...t, project })
  }
  return { shared, tasks }
}
export type SharedWork = ReturnType<typeof sharedWork>


export function messageParts(text: string) {
  const result: { label: string; href?: string }[] = []
  let index = 0
  for (const match of text.matchAll(/(?:https?:\/\/|\/todo#)[^\s<>"'，。！？、；（）【】「」]+/gi)) {
    const label = match[0].replace(/[.,;:!?)]*$/, '')
    let href: string
    if (label.startsWith('/todo#')) {
      if (match.index && /[\w/]/.test(text[match.index - 1])) continue
      href = label
    } else {
      try {
        const url = new URL(label)
        if (url.username || url.password || !/^https?:$/.test(url.protocol)) continue
        href = url.href
      } catch { continue }
    }
    if (index < match.index) result.push({ label: text.slice(index, match.index) })
    result.push({ label, href })
    index = match.index + label.length
  }
  if (index < text.length) result.push({ label: text.slice(index) })
  return result
}
