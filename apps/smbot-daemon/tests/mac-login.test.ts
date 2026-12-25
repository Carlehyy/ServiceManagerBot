import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { desktopIntegration } from "../src/mac-login.js"
import { bundledCli, macHook, resources } from "../src/codex-bridge.js"

it.skipIf(process.platform === "win32")("owns only its private Mac entry and never replaces a custom CLI", () => {
  const home = mkdtempSync(join(tmpdir(), "mac login "))
  const hook = join(home, "smbot-codex")
  let path = "/custom"
  const run = (action: string, key: string, value = "") => {
    expect(key).toBe("CODEX_CLI_PATH")
    if (action !== "getenv") path = value
    return path
  }
  try {
    expect(desktopIntegration(home, true, run)).toBe("custom")
    expect(existsSync(hook)).toBe(false)
    path = ""
    for (let i = 0; i < 2; i++) expect(desktopIntegration(home, true, run)).toBe("ready")
    expect(path).toBe(hook)
    expect(statSync(hook).mode & 0o777).toBe(0o700)
    expect(readFileSync(hook, "utf8")).toBe(macHook)
    path = ""
    desktopIntegration(home, true, run)
    expect(path).toBe(hook)
    desktopIntegration(home, false, run)
    expect(path).toBe("")
    expect(existsSync(hook)).toBe(false)
    desktopIntegration(home, true, run)
    path = "/other"
    desktopIntegration(home, false, run)
    expect(path).toBe("/other")
    writeFileSync(hook, "foreign", { mode: 0o600 })
    expect(() => desktopIntegration(home, true, run)).toThrow()
    expect(() => desktopIntegration(home, false, run)).toThrow()
    expect(readFileSync(hook, "utf8")).toBe("foreign")
  } finally { rmSync(home, { recursive: true, force: true }) }
})

it.skipIf(process.platform === "win32")("only bridges implicit Desktop stdio and preserves literal arguments", () => {
  const home = mkdtempSync(join(tmpdir(), "codex test "))
  const hook = join(home, "smbot-codex")
  const bundle = join(home, "smbot-daemon.cjs")
  try {
    for (const which of ["original", "node"])
      writeFileSync(join(home, which), '#!/bin/sh\nprintf "%s\\n" "$0" "$@"\n', { mode: 0o700 })
    writeFileSync(hook, macHook.replace(bundledCli, home + "/original").replaceAll(resources, home), { mode: 0o700 })
    const server = ["-c", "x=a b", "app-server", "--analytics-default-enabled"]
    const invoke = (args: string[], name = "Codex Desktop") => execFileSync(hook, args, {
      env: { CODEX_INTERNAL_ORIGINATOR_OVERRIDE: name }, encoding: "utf8",
    }).trim().split("\n")
    expect(invoke(server)[0]).toBe(home + "/original")
    writeFileSync(bundle, "")
    expect(invoke(server)).toEqual([home + "/node", bundle, "codex-bridge", ...server])
    for (const arg of ["--listen=unix://", "--stdio", "--help", "--startup-test"])
      expect(invoke([...server, arg])).toEqual([home + "/original", ...server, arg])
    expect(invoke(server, "editor")).toEqual([home + "/original", ...server])
  } finally { rmSync(home, { recursive: true, force: true }) }
})
