// Serialized into the Mac launcher. This runs only in ZCode's packaged renderer.
// A button belongs to the visible session containing it. Its menu lives in a portal.
export async function zcodeWindow(change) {
  if (
    location.href.split(/[?#]/)[0] !==
    "file:///Applications/ZCode.app/Contents/Resources/app.asar/out/renderer/index.html"
  )
    return []
  const find = (root, id) => root?.querySelector('[data-testid="' + id + '"]')
  const panes = () =>
    Array.from(document.querySelectorAll("[data-session-id]")).filter((x) => x.getClientRects().length)
  const inspect = (pane) => {
    const id = pane.dataset.sessionId
    const trigger = find(pane, "chat-model-select-trigger")
    const encoded = trigger?.dataset.modelCurrentValue?.split(":")
    if (!id || !trigger || encoded?.length !== 3 || encoded[0] !== "custom") return
    const model = decodeURIComponent(encoded[1]) + "\\" + decodeURIComponent(encoded[2])
    // In a background window the animated text can trail the selection by
    // several seconds. The accessible name is committed with the actual choice.
    if (!find(trigger, "composer-thought-meter")) return
    const suffix = trigger.ariaLabel?.trim().split(/\s+/).at(-1)?.toLowerCase()
    const thought = { 低: "low", 中: "medium", 高: "high", 最高: "max", 超高: "xhigh", 关闭: "off" }[suffix] ?? suffix
    const matches = Array.from(document.querySelectorAll("[data-task-item-key]")).filter((x) =>
      x.dataset.taskItemKey.endsWith(":" + id),
    )
    if (matches.length !== 1 || !thought || !/^(off|none|minimal|low|medium|high|xhigh|max)$/.test(thought)) return
    const cwd = matches[0].dataset.taskItemKey.slice(0, -id.length - 1)
    return { id, model, thought, cwd }
  }
  if (change) throw Error("ZCode 桌面仅供读取")
  const visible = panes().map(inspect)
  if (visible.some(row => !row)) throw Error("无法核对可见会话")
  return visible
}
