export type SendingTurn = { id: string; room?: string; stopping: boolean }

type Snapshot = {
  run?: { room?: string }
  rooms: { id: string; messages: { role: string; requestId?: string }[] }[]
}

// A first send has no room ID until the server saves it. A stopped turn in an
// existing room need not move that room to the head of the history list.
export function recoverAssistantTurn(space: Snapshot, turn: SendingTurn) {
  if (space.run) return { room: space.run.room, clearComposer: false }
  const saved = space.rooms.find(room =>
    (!turn.room || room.id === turn.room) &&
    room.messages.some(message => message.role === 'assistant' && message.requestId === turn.id))
  return { room: saved?.id ?? turn.room, clearComposer: !!saved && turn.stopping }
}
