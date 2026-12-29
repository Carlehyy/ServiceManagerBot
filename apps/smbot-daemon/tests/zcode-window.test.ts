import { expect, it, vi } from "vitest"

// Test the exact function embedded in the launcher, with two independently owned composers.
it("ZCode desktop observation never opens a menu or partially changes the model", async () => {
  const script = "../scripts/zcode-window.mjs"
  const { zcodeWindow } = await import(script)
  let active = "a",
    open = false
  const other = vi.fn(),
    choose = vi.fn(() => {
      trigger.dataset.modelCurrentValue = "custom:custom%3Aqa:pro"
    })
  const slider = { value: "0", dataset: { levels: '["high"]' }, ariaDisabled: "false" }
  const menu = {
    querySelector: () => slider,
    querySelectorAll: () => [
      {
        dataset: { testid: "chat-model-select-item-custom:custom%3Aqa:pro" },
        getClientRects: () => [1],
        click: choose,
      },
    ],
  }
  const trigger = {
    dataset: { modelCurrentValue: "custom:custom%3Aqa:fast" },
    isConnected: true,
    ariaLabel: "QA/fast 高",
    getAttribute: (name: string) => (name === "aria-expanded" ? String(open) : "menu-a"),
    click: () => {
      open = !open
    },
    querySelector: () => ({ previousElementSibling: { textContent: "低" } }),
  }
  const pane = {
    dataset: {
      get sessionId() {
        return active
      },
    },
    getClientRects: () => [1],
    contains: () => true,
    querySelector: () => trigger,
  }
  const second = { ...pane, dataset: { sessionId: "b" }, querySelector: () => ({ ...trigger, click: other }) }
  const keys = ["a", "b"].map((id) => ({ dataset: { taskItemKey: "/project:" + id } }))
  vi.stubGlobal("location", {
    href: "file:///Applications/ZCode.app/Contents/Resources/app.asar/out/renderer/index.html",
  })
  vi.stubGlobal("document", {
    getElementById: (id: string) => (open && id === "menu-a" ? menu : null),
    querySelectorAll: (selector: string) => (selector === "[data-session-id]" ? [pane, second] : keys),
  })
  try {
    const expected = (await zcodeWindow())[0]
    expect(expected).toMatchObject({ id: "a", cwd: "/project", model: "custom:qa\\fast", thought: "high" })
    const change = {
      id: "a",
      expected,
      target: { model: "custom:qa\\pro", thought: "high" },
      deadline: Date.now() + 2000,
    }
    await expect(zcodeWindow({ ...change, target: { ...change.target, thought: "max" } })).rejects.toThrow()
    expect((await zcodeWindow())[0]).toEqual(expected)
    await expect(zcodeWindow(change)).rejects.toThrow()
    expect(open).toBe(false)
    expect(choose).not.toHaveBeenCalled()
    expect(other).not.toHaveBeenCalled()
    trigger.dataset.modelCurrentValue = "unknown"
    await expect(zcodeWindow()).rejects.toThrow()
  } finally {
    vi.unstubAllGlobals()
  }
})

it.each([0, 2, null])("ZCode launcher refuses to open a second window on process lookup status %s", async status => {
  const launch = vi.fn(() => { throw Error("unexpected GUI launch") })
  vi.doMock("node:child_process", () => ({ spawnSync: () => ({ status }), spawn: launch }))
  try {
    vi.resetModules()
    await expect(import("../src/live/zcode.js")).rejects.toThrow(/ZCode/)
    expect(launch).not.toHaveBeenCalled()
  } finally {
    vi.doUnmock("node:child_process")
    vi.resetModules()
  }
})
