import { unzipSync } from "fflate"
import { existsSync } from "node:fs"
import { execFile, spawn } from "node:child_process"
import { lstat, mkdtemp, readFile, readdir, readlink, rm, stat, unlink, writeFile } from "node:fs/promises"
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

async function createProfile() {
  const dir = await mkdtemp(join(tmpdir(), "smbot-preview-"))
  const executable = process.env.SMBOT_SOFFICE || (process.platform === "win32"
    ? join(process.env.ProgramFiles || "C:\\Program Files", "LibreOffice", "program", "soffice.com") : "soffice")
  const args = ["-env:UserInstallation=" + pathToFileURL(join(dir, "profile")).href, "--headless", "--norestore"]
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_CACHE_HOME: join(dir, "cache"), TMPDIR: dir, TEMP: dir, TMP: dir }
  // Some headless macOS builds use fontconfig without the system CJK font directories.
  if (process.platform === "darwin" && !env.FONTCONFIG_FILE) {
    env.FONTCONFIG_FILE = join(dir, "fonts.conf")
    try {
      await writeFile(env.FONTCONFIG_FILE, "<fontconfig><dir>/System/Library/Fonts</dir><dir>/Library/Fonts</dir>"
        + "<dir>~/Library/Fonts</dir><cachedir prefix=\"xdg\">fontconfig</cachedir></fontconfig>", { mode: 0o600 })
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw error
    }
  }
  return { dir, executable, args, env }
}

// Linux 的 soffice 启动器退出后可能遗留 /tmp 中的 IPC 套接字。
// 只认当前子进程实际打开的监听描述符，无法核实归属时不清理。
async function ownedSocket(pid: number) {
  const tasks = `/proc/${pid}/task`
  const sockets = new Set<string>()
  for (const task of await readdir(tasks)) {
    const children = await readFile(join(tasks, task, "children"), "utf8")
    for (const id of children.match(/\d+/g) ?? []) {
      const dir = `/proc/${id}/fd`
      for (const fd of await readdir(dir)) {
        const target = await readlink(join(dir, fd)).catch(() => "")
        if (target.startsWith("socket:")) sockets.add(target)
      }
    }
  }
  for (const line of (await readFile("/proc/net/unix", "utf8")).split("\n")) {
    const fields = line.trim().split(/\s+/)
    const file = fields[7]
    if (!file || !/^\/tmp\/OSL_PIPE_\d+_SingleOfficeIPC_[0-9a-f]+$/i.test(file) || !sockets.has(`socket:[${fields[6]}]`)) continue
    const before = await lstat(file)
    if (before.isSocket() && before.uid === process.getuid?.()) return async () => {
      const after = await lstat(file)
      if (after.isSocket() && after.ino === before.ino && after.dev === before.dev) await unlink(file)
    }
  }
}

async function prepare() {
  const profile = await createProfile()
  const { dir, executable, args, env } = profile
  // Linux 上同一 UserInstallation 的第二次调用由 LibreOffice 转发给已有进程。
  // 不启用网络监听。预启动阶段不读取文件，进程至多接收一份文档。
  const child = spawn(executable, [...args, "--nodefault", "--nofirststartwizard"], {
    cwd: dir, env, stdio: "ignore", detached: true,
  })
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()))
  child.on("error", () => {}) // 启动失败时仍走普通转换路径。
  async function stop() {
    const kill = (signal: NodeJS.Signals) => {
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
      try { process.kill(signal === "SIGTERM" ? child.pid : -child.pid, signal) } catch { /* 已退出 */ }
    }
    const cleanup = child.pid && child.exitCode === null && child.signalCode === null
      ? await ownedSocket(child.pid).catch(() => undefined) : undefined
    kill("SIGTERM")
    const force = setTimeout(() => kill("SIGKILL"), 1500)
    await closed
    clearTimeout(force)
    await cleanup?.().catch(() => {})
  }
  // 等待配置锁，避免两个进程同时初始化空目录。
  for (let i = 0; i < 100 && child.pid && child.exitCode === null && child.signalCode === null; i++) {
    if (existsSync(join(dir, "profile", ".lock"))) return { ...profile, stop }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  await stop()
  await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  return null
}

export class OfficePreview {
  private standby?: Promise<Awaited<ReturnType<typeof prepare>>>
  private timer?: NodeJS.Timeout
  private closed = false
  private active = false

  constructor(private readonly enabled = process.platform === "linux" && process.env.SMBOT_OFFICE_WARMUP === "1") {}

  warm() {
    if (!this.enabled || this.closed || this.standby || this.active) return
    this.standby = prepare().catch(() => null)
    this.timer = setTimeout(() => { void this.discard().catch(() => {}) }, 120000)
    this.timer.unref()
  }

  private take() {
    clearTimeout(this.timer)
    const pending = this.standby
    this.standby = undefined
    return pending
  }

  private async discard() {
    const profile = await this.take()
    if (!profile) return
    await profile.stop()
    await rm(profile.dir, { recursive: true, force: true, maxRetries: 3 })
  }

  close() {
    this.closed = true
    return this.discard()
  }

  async convert(data: Buffer, ext: string, fitSheet = false) {
    if (!office.has(ext)) throw Error()
    if (this.active) throw new FileProblem("平台正在转换其他文档，请稍后重试")
    this.active = true
    try {
      const warm = await this.take()
      const profile = warm ?? await createProfile()
      try {
        return await convertOffice(data, ext, profile, fitSheet)
      } finally {
        await warm?.stop()
        await rm(profile.dir, { recursive: true, force: true, maxRetries: 3 })
      }
    } finally {
      this.active = false
      this.warm()
    }
  }
}

// SinglePageSheets also exports hidden sheets and ignores print ranges. Request it only
// for a short, single worksheet without layout restrictions. Use Calc's normal PDF
// export when the workbook cannot be inspected or needs its own print settings.
export function fitWorksheet(data: Buffer): boolean {
  try {
    const files = unzipSync(data, { filter: f => {
      if (!/^xl\/(workbook|worksheets\/sheet\d+)\.xml$/i.test(f.name)) return false
      if (f.originalSize > 256 * 1024 || (f.name.toLowerCase().startsWith("xl/worksheets/") && f.name !== "xl/worksheets/sheet1.xml")) throw Error()
      return true
    } })
    const book = Buffer.from(files["xl/workbook.xml"] ?? []).toString()
    const sheet = Buffer.from(files["xl/worksheets/sheet1.xml"] ?? []).toString()
    return (book.match(/<sheet\s/g) ?? []).length === 1 && !/hidden|print_area|&#/i.test(book)
      && !/hidden|<pageSetup\b|<rowBreaks|<colBreaks/i.test(sheet)
      && /<dimension\s+ref=["'](?:[A-P]\d{1,2}:)?[A-P]\d{1,2}["']/.test(sheet)
  } catch { return false }
}

async function convertOffice(data: Buffer, ext: string, profile: Awaited<ReturnType<typeof createProfile>>, fitSheet: boolean) {
  const { dir, executable, args, env } = profile
  try {
    const input = join(dir, "document." + ext)
    await writeFile(input, data, { mode: 0o600 })
    const format = fitSheet && ext === "xlsx" && fitWorksheet(data) ? 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}' : "pdf"
    await run(executable, [...args, "--convert-to", format, "--outdir", dir, input],
      { cwd: dir, timeout: 45000, windowsHide: true, maxBuffer: 65536, env })
    const output = join(dir, "document.pdf")
    if ((await stat(output)).size > 64 * 1024 * 1024) throw new FileProblem("转换后的 PDF 超过 64 MiB")
    return await readFile(output)
  } catch (error) {
    if (error instanceof FileProblem) throw error
    throw new FileProblem((error as NodeJS.ErrnoException).code === "ENOENT" && (error as NodeJS.ErrnoException).syscall?.startsWith("spawn")
      ? "平台未安装 LibreOffice，请下载后查看" : "文档转换失败，请检查文件是否加密或损坏")
  }
}
