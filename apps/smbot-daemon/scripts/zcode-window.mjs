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
  if (!change) return panes().map(inspect).filter(Boolean)
  const { id, expected, target, deadline } = change
  const pane = panes().find((p) => p.dataset.sessionId === id)
  const trigger = find(pane, "chat-model-select-trigger")
  const valid = () => {
    if (
      !trigger?.isConnected ||
      Date.now() >= deadline ||
      pane.dataset.sessionId !== id ||
      !pane.contains(trigger) ||
      !pane.getClientRects().length
    )
      throw Error()
    const current = inspect(pane)
    if (!current || current.cwd !== expected.cwd) throw Error()
    return current
  }
  const menu = () => document.getElementById(trigger.getAttribute("aria-controls"))
  // Chromium throttles timers in background windows. Wait for the composer's
  // actual DOM commit, even when the website has focus.
  const wait = async (check) => {
    while (true) {
      const current = valid()
      const value = !trigger.disabled && check(current)
      if (value) return value
      await new Promise((resolve) => {
        const observer = new MutationObserver(finish)
        const timeout = setTimeout(finish, Math.min(120, Math.max(1, deadline - Date.now())))
        function finish() {
          clearTimeout(timeout)
          observer.disconnect()
          resolve()
        }
        observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
      })
    }
  }
  const start = valid()
  if (
    trigger.disabled ||
    !find(pane, "v4-composer-send") ||
    start.model !== expected.model ||
    start.thought !== expected.thought ||
    trigger.getAttribute("aria-expanded") !== "false"
  )
    throw Error()
  const [provider, model, ...extra] = target.model.split("\\")
  if (!provider || !model || extra.length) throw Error()
  const key = "chat-model-select-item-custom:" + encodeURIComponent(provider) + ":" + encodeURIComponent(model)
  trigger.click()
  try {
    await wait(() => menu())
    if (target.model !== expected.model) {
      const option = Array.from(menu().querySelectorAll('[role="option"]')).find((x) => x.dataset.testid === key)
      if (!option || option.disabled || option.ariaDisabled === "true" || !option.getClientRects().length) throw Error()
      option.click()
      await wait(
        (current) =>
          current.model === target.model && find(menu(), "composer-thought-slider")?.ariaDisabled === "false",
      )
    }
    const slider = await wait(() => find(menu(), "composer-thought-slider"))
    const levels = JSON.parse(slider.dataset.levels)
    if (!Array.isArray(levels) || valid().model !== target.model) throw Error()
    const index = levels.indexOf(target.thought)
    if (index < 0 || slider.disabled || slider.ariaDisabled === "true") throw Error()
    if (+slider.value !== index) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(slider, String(index))
      slider.dispatchEvent(new Event("input", { bubbles: true }))
      slider.dispatchEvent(new Event("change", { bubbles: true }))
      await wait(
        (current) =>
          current.model === target.model &&
          current.thought === target.thought &&
          Number(find(menu(), "composer-thought-slider")?.value) === index,
      )
    }
  } finally {
    if (
      trigger.isConnected &&
      pane.dataset.sessionId === id &&
      menu() &&
      trigger.getAttribute("aria-expanded") === "true"
    )
      trigger.click()
  }
  return await wait((current) => current.model === target.model && current.thought === target.thought && current)
}
