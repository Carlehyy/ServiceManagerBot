import { strToU8, zipSync } from "fflate"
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

it.skipIf(process.platform === "win32")("超级助理在隐藏表、打印范围和大表上保留工作簿分页，短表仍整页预览", async () => {
  const root = await mkdtemp(join(tmpdir(), "assistant-worksheet-"))
  const executable = join(root, "soffice")
  const office = new OfficePreview(false)
  try {
    // Return the actual export format requested by the converter.
    await writeFile(executable, '#!/bin/sh\nset -e\nwhile [ "$1" != "--convert-to" ]; do shift; done\nprintf %s "$2" > document.pdf\n', { mode: 0o700 })
    vi.stubEnv("SMBOT_SOFFICE", executable)
    const exportFormat = async (extra = "", setup = "", dimension = "A1:F8", fit = true) => {
      const bytes = zipSync({
        "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Report"/>' + extra + '</sheets></workbook>'),
        "xl/worksheets/sheet1.xml": strToU8('<worksheet><dimension ref="' + dimension + '"/>' + setup + '</worksheet>'),
      })
      return (await office.convert(Buffer.from(bytes), "xlsx", fit)).toString()
    }
    expect(await exportFormat()).toContain("SinglePageSheets")
    for (const state of ["hidden", "veryHidden"])
      expect(await exportFormat('<sheet name="Data" state="' + state + '"/>')).toBe("pdf")
    expect(await exportFormat("", '<pageSetup fitToWidth="1"/>')).toBe("pdf")
    expect(await exportFormat("", "", "A1:B800")).toBe("pdf")
    expect(await exportFormat("", "", "A1:C3", false)).toBe("pdf")
    expect((await office.convert(Buffer.from("invalid"), "xlsx", true)).toString()).toBe("pdf")
  } finally {
    await office.close()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})
