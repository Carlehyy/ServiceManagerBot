type Space = { rooms: { id: string }[]; main?: string; run?: { room?: string } }

const preference = (username: string) => 'smbot.assistant.room.' + username

export function rememberAssistantRoom(username: string, room: string) {
  try {
    localStorage.setItem(preference(username), room)
  } catch {
    // Storage is optional. The open window still owns the current selection.
  }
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
