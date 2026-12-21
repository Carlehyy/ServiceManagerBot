import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { OfficePreview } from "../src/admin/employee-preview.js"

it.skipIf(process.platform === "win32")("待机实例只消费一次，异常和关闭后清理，不复用文档配置", async () => {
  const root = await mkdtemp(join(tmpdir(), "test-office-"))
  const executable = join(root, "soffice")
  const log = join(root, "profiles")
  const profiles = async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean)
  const office = new OfficePreview(true)
  try {
    await writeFile(executable, `#!/bin/sh
set -e
if [ "$4" = "--nodefault" ]; then
  mkdir profile
  echo "$PWD" >> "$TEST_OFFICE_LOG"
  touch profile/.lock
  exec sleep 15
fi
if [ ! -f profile/.lock ]; then exit 1; fi
if [ -e document.xlsx ]; then exit 2; fi
cp document.docx document.pdf
`, { mode: 0o700 })
    vi.stubEnv("SMBOT_SOFFICE", executable)
    vi.stubEnv("TEST_OFFICE_LOG", log)
    office.warm()
    office.warm()
    const first = office.convert(Buffer.from("first"), "docx")
    await expect(office.convert(Buffer.from("busy"), "docx")).rejects.toThrow("正在转换")
    expect((await first).toString()).toBe("first")
    await expect(office.convert(Buffer.from("bad"), "xlsx")).rejects.toThrow("转换失败")
    expect((await office.convert(Buffer.from("last"), "docx")).toString()).toBe("last")
    await office.close()
    const dirs = await profiles()
    expect(dirs).toHaveLength(4)
    expect(new Set(dirs).size).toBe(4)
    expect(dirs.some(dir => existsSync(dir))).toBe(false)
  } finally {
    await office.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
