/**
 * 受保护落盘：节点令牌与控制令牌属于「一旦泄露即可冒充本机」的材料，
 * 必须用 DPAPI（CurrentUser）保护，只有同一 Windows 账号能解开。
 *
 * 这里参照 `apps/smbot/src/agent/acp/secrets.ts` 里 `dpapiProtector` 的做法，用一次性
 * `powershell.exe -EncodedCommand` 调 `ProtectedData`；不复用那个模块是因为它还会带入平台侧的
 * 密钥文件语义，Daemon 只需要「加密一段字节」。
 *
 * 非 Windows 只用于测试环境：退化为 0600 明文文件，并在文件里显式标注，绝不当成受保护存储。
 */
import { spawnSync } from "node:child_process"
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"

/** 加熵：同一账号下别的程序的 DPAPI 密文不能拿来做同样用途。 */
const DPAPI_ENTROPY = "ServiceManagerBot:daemon:config:v1"

export interface Protector {
  /** 保护方式标识，写进文件头，读取时据此判断是否需要解密。 */
  readonly kind: "dpapi" | "plain"
  protect(plain: Buffer): Buffer
  unprotect(blob: Buffer): Buffer
}

export class ProtectError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = "ProtectError"
    this.code = code
  }
}

function powerShell(method: "Protect" | "Unprotect", input: Buffer, powershell: string): Buffer {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$bytes = [Convert]::FromBase64String(([Console]::In.ReadToEnd()).Trim())",
    `$entropy = [Text.Encoding]::UTF8.GetBytes('${DPAPI_ENTROPY}')`,
    `$out = [Security.Cryptography.ProtectedData]::${method}($bytes, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join("\n")
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    input: `${input.toString("base64")}\n`,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
    shell: false,
  })
  if (result.error || result.status !== 0 || typeof result.stdout !== "string") {
    throw new ProtectError("protect_failed", "DPAPI 调用失败，无法保护或解开本机配置")
  }
  const bytes = Buffer.from(result.stdout.trim(), "base64")
  if (bytes.length === 0) throw new ProtectError("protect_failed", "DPAPI 返回空结果")
  return bytes
}

/** Windows 上必须走 DPAPI；其它平台只是测试环境，明文保存并标注。 */
export function createProtector(platform: NodeJS.Platform = process.platform, powershell = "powershell.exe"): Protector {
  if (platform !== "win32") return { kind: "plain", protect: (plain) => plain, unprotect: (blob) => blob }
  return {
    kind: "dpapi",
    protect: (plain) => powerShell("Protect", plain, powershell),
    unprotect: (blob) => powerShell("Unprotect", blob, powershell),
  }
}

/**
 * 原子写：先写同目录暂存文件再改名，避免半截文件被下一次启动读到。
 * 0600 权限在 Windows 上不生效，真正的保护来自 DPAPI 密文。
 */
export function writeFileAtomic(file: string, data: Buffer): void {
  const staging = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(staging, data, { mode: 0o600, flag: "wx" })
    const handle = openSync(staging, "r+")
    try {
      fsyncSync(handle)
    } finally {
      closeSync(handle)
    }
    renameSync(staging, file)
  } finally {
    try {
      rmSync(staging, { force: true })
    } catch {
      // 暂存文件里只有受保护的内容，清理失败不影响已经改名成功的目标文件。
    }
  }
}

export function readFileIfExists(file: string): Buffer | null {
  try {
    return readFileSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null
    throw error
  }
}
