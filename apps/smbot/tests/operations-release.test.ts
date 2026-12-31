import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it, onTestFinished } from "vitest"

it("ships only active explicit operations trailers, following a revert and a later fix", () => {
  const cwd = mkdtempSync(join(tmpdir(), "release-ops-"))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgSign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim()
  git("init", "-q")
  const manifest = (checks = "") =>
    execFileSync(process.execPath, [resolve("scripts/operations-release.mjs"), "--print"], {
      cwd,
      env: { ...process.env, SMBOT_VERIFIED_REGRESSIONS: checks },
      encoding: "utf8",
    })
  const id = "OPS-1234567890ABCDEF"
  const commit = (message: string) => git("commit", "--allow-empty", "-m", message)
  commit("mention Operations-Fix: " + id)
  expect(manifest()).not.toContain(id)
  commit("repaired\n\nOperations-Fix: " + id)
  const old = git("rev-parse", "HEAD")
  commit("unrelated")
  expect(manifest()).toContain(old)
  commit("roll back\n\nOperations-Revert: " + id)
  expect(manifest()).not.toContain(id)
  commit("fixed again\n\nOperations-Fix: " + id)
  expect(manifest()).toContain(git("rev-parse", "HEAD"))
  expect(manifest()).not.toContain(old)
  const tip = git("rev-parse", "HEAD")
  const checks = (sha: string) =>
    manifest(sha + "," + id + ",OPS-0000000000000000").split("operationsRegression")[1]
  expect(checks(old)).not.toContain(id)
  expect(checks(tip)).toContain(id)
  expect(checks(tip)).not.toContain("OPS-0000000000000000")
  commit("cancel\n\nOperations-Revert: " + id)
  expect(checks(git("rev-parse", "HEAD"))).not.toContain(id)
})
