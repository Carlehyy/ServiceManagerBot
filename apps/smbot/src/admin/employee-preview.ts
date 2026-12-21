import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"

const run = promisify(execFile)
const office = new Set(["doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp"])
const text = new Set("txt md markdown log csv tsv json xml yaml yml toml ini css js jsx ts tsx py java go rs sh sql html c cpp h cs".split(" "))
const images = new Map([["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"], ["webp", "image/webp"], ["gif", "image/gif"]])

export class FileProblem extends Error {}

export function previewFormat(path: string) {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? ""
  const type = images.get(ext) ?? (text.has(ext) ? "text/plain" : ext === "pdf" || office.has(ext) ? "application/pdf" : null)
  if (!type) throw new FileProblem("此格式暂不支持预览，可下载后查看")
  return { type, convert: office.has(ext) ? ext : null, limit: type === "text/plain" ? 2 : 32 }
}

export async function convertOffice(data: Buffer, ext: string) {
  if (!office.has(ext)) throw Error()
  const dir = await mkdtemp(join(tmpdir(), "smbot-preview-"))
  try {
    const input = join(dir, "document." + ext)
    await writeFile(input, data, { mode: 0o600 })
    const executable = process.env.SMBOT_SOFFICE || (process.platform === "win32"
      ? join(process.env.ProgramFiles || "C:\\Program Files", "LibreOffice", "program", "soffice.com") : "soffice")
    await run(executable, ["-env:UserInstallation=" + pathToFileURL(join(dir, "profile")).href,
      "--headless", "--norestore", "--convert-to", "pdf", "--outdir", dir, input],
    {
      cwd: dir, timeout: 45000, windowsHide: true, maxBuffer: 65536,
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache"), TMPDIR: dir, TEMP: dir, TMP: dir },
    })
    const output = join(dir, "document.pdf")
    if ((await stat(output)).size > 64 * 1024 * 1024) throw new FileProblem("转换后的 PDF 超过 64 MiB")
    return await readFile(output)
  } catch (error) {
    if (error instanceof FileProblem) throw error
    throw new FileProblem((error as NodeJS.ErrnoException).code === "ENOENT" && (error as NodeJS.ErrnoException).syscall?.startsWith("spawn")
      ? "平台未安装 LibreOffice，请下载后查看" : "文档转换失败，请检查文件是否加密或损坏")
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
