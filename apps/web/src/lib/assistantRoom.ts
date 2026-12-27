type Space = { rooms: { id: string }[]; main?: string; run?: { room?: string } }

const preference = (username: string) => 'smbot.assistant.room.' + username

export function rememberAssistantRoom(username: string, room: string) {
  try {
    localStorage.setItem(preference(username), room)
  } catch {
    // Storage is optional. The open window still owns the current selection.
  }
}

export function lastAssistantRoom(username: string) {
  try {
    const id = localStorage.getItem(preference(username))
    return id && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ? id : null
  } catch { return null }
}

export function restoreAssistantRoom(username: string, space: Space, linkedRoom?: string) {
  // A new task can be running before its first message appears in history.
  if (space.run) return space.run.room
  let id = linkedRoom
  if (!id) {
    try {
      id = localStorage.getItem(preference(username)) ?? undefined
    } catch {
      return space.main
    }
  }
  return space.rooms.find(room => room.id === id)?.id ?? space.main
}
