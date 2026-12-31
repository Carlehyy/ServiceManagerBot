// The transport can close late (or reset) after the protocol has already
// finished. Recognize only complete SSE records, never text inside a delta.
// The adapter still validates the transcript before it can produce a reply.
export function streamEnd(protocol: string, apiMode?: string) {
  const decoder = new TextDecoder()
  let partial = ""
  let lines: string[] = []
  const chat = protocol !== "anthropic" && apiMode !== "responses"
  return (chunk: Buffer) => {
    const pieces = decoder.decode(chunk, { stream: true }).split("\n")
    for (let i = 0; i < pieces.length - 1; ++i) {
      const line = (partial + pieces[i]!).replace(/\r$/, "")
      partial = ""
      if (line) {
        if (line.startsWith("data:")) lines.push(line.slice(5).trimStart())
        continue
      }
      if (!lines.length) continue
      const data = lines.join("\n").trim()
      lines = []
      if (chat) {
        if (data === "[DONE]") return true
      } else if (data.includes("message_stop") || data.includes("response.completed") || data.includes("response.incomplete")) {
        try {
          const type = JSON.parse(data)?.type
          if (protocol === "anthropic" ? type === "message_stop" :
            type === "response.completed" || type === "response.incomplete") return true
        } catch { /* Leave malformed events to the adapter. */ }
      }
    }
    partial += pieces.at(-1)!
    return false
  }
}

// A socket can end cleanly partway through the last data line. A partial
// JSON token fails inside the SDK before it can report the missing finish.
export function cutFrame(text: string) {
  const last = text.slice(text.lastIndexOf("\n") + 1)
  if (!/^data:[ \t]*\{/.test(last)) return false
  try {
    JSON.parse(last.slice(5))
    return false
  } catch {
    return true
  }
}
