import type { FastifyInstance } from "fastify"
import { z } from "zod"
import {
  ensureSshIdentity, runSshCommand, scanSshHost, sshAddressKey, sshConnectionArgs, sshFailureKind, sshIdentityPaths, sshTool,
  trustedSshHost, trustSshHost, type SshCommandRunner, type SshIdentityHost,
} from "../agent/acp/ssh-identity.js"
import { removeSshMaterial, removeSshMaterialOf } from "../agent/acp/workspace-commit.js"
import { recordAdminAudit } from "./audit.js"
import { acpAccess, canAccess } from "./acp-access.js"
import type { AdminDeps } from "./routes.js"

export interface SshCheckResult { ok: boolean; requiresTrust?: boolean; fingerprint?: string; changed?: boolean }

function sshCheckMessage(kind: ReturnType<typeof sshFailureKind>, os: SshIdentityHost["os"]): string {
  if (kind === "denied") return os === "linux"
    ? "密钥登录被拒绝，请确认公钥已加入目标账号的 authorized_keys，并检查目录与文件权限"
    : "密钥登录被拒绝，请将平台公钥加入目标 Windows 账号允许的公钥列表"
  if (kind === "changed" || kind === "unknown") return "主机指纹校验失败，请重新检测并核对指纹"
  if (kind === "refused") return "SSH 连接被目标电脑拒绝，请确认 SSH 服务已启动，并检查登记端口和防火墙"
  if (kind === "timeout") return "SSH 连接超时，请确认目标电脑已开机且未休眠，并检查网络、VPN、登记地址和端口"
  if (kind === "resolve") return "无法解析 SSH 主机地址，请检查平台登记的主机名或 DNS"
  return "SSH 非交互连接失败，请核对目标账号、公钥权限和远程 Shell"
}

/** 两个后台监听入口共享同一服务，连接检查和指纹确认不会并发改写材料。 */
export class AcpSshService {
  private readonly busy = new Set<string>()
  constructor(readonly configDir: string, private readonly runner: SshCommandRunner = runSshCommand) {}

  private async operation<T>(host: SshIdentityHost, run: () => Promise<T>): Promise<T> {
    const key = sshIdentityPaths(this.configDir, host).identityFile
    if (this.busy.has(key)) throw new Error("这台主机正在执行 SSH 操作，请稍后重试")
    this.busy.add(key)
    try { return await run() } finally { this.busy.delete(key) }
  }

  publicKey(host: SshIdentityHost): Promise<{ publicKey: string }> {
    return this.operation(host, () => ensureSshIdentity(this.configDir, host, this.runner))
  }

  check(host: SshIdentityHost): Promise<SshCheckResult> {
    return this.operation(host, async () => {
      const key = await scanSshHost(host, this.runner)
      if (!trustedSshHost(this.configDir, host, key)) return { ok: false, requiresTrust: true, fingerprint: key.fingerprint }
      const marker = "SMBOT_SSH_READY"
      const script = host.os === "windows"
        ? `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(`[Console]::Write('${marker}')`, "utf16le").toString("base64")}`
        : `printf '${marker}'`
      let result
      try {
        result = await this.runner(sshTool("ssh"), sshConnectionArgs(host, sshIdentityPaths(this.configDir, host), script), 20_000)
      } catch (error) {
        const detail = error instanceof Error ? error.message : ""
        if (/SSH 操作超时/i.test(detail)) throw new Error(sshCheckMessage("timeout", host.os))
        throw error
      }
      if (result.code !== 0 || result.stdout.trim() !== marker) throw new Error(sshCheckMessage(sshFailureKind(result.stderr), host.os))
      return { ok: true }
    })
  }

  trust(host: SshIdentityHost, fingerprint: string): Promise<void> {
    return this.operation(host, () => trustSshHost(this.configDir, host, fingerprint, this.runner))
  }
}

const bodySchema = z.object({ revision: z.string().min(1) }).strict()
const trustSchema = bodySchema.extend({ fingerprint: z.string().regex(/^ssh-ed25519 SHA256:[A-Za-z0-9+/]{43}$/) }).strict()
const HOST_ID = /^[a-z][a-z0-9_-]{0,47}$/

export function registerAcpSshRoutes(app: FastifyInstance, deps: AdminDeps): void {
  // 材料目录与助手实际启动时读取的目录必须是同一个：一律取注册表的配置目录，不另行拼路径。
  const service = deps.acpSsh ?? new AcpSshService(deps.loader.acpRegistry.configDir)
  for (const action of ["key", "check", "trust"] as const) {
    app.post<{ Params: { hostId: string } }>(`/api/admin/acp/hosts/:hostId/ssh/${action}`, { bodyLimit: 2048 }, async (req, reply) => {
      reply.header("cache-control", "no-store")
      const audit = (status: number) => recordAdminAudit({
        baseDir: deps.baseDir, operator: req.authUser?.username ?? "bearer-token", category: "本机执行",
        action: `acp-ssh-${action}`, target: "ACP", scope: String(status), allowed: status === 200,
      })
      const reject = (status: number, error: string) => { audit(status); return reply.code(status).send({ ok: false, error }) }
      const access = acpAccess(req)
      if (!access.ok) return reject(access.status, access.error)
      const { operator } = access
      if (deps.hostDiagnostics === false && !deps.acpSsh) return reject(503, "当前实例未启用真实 SSH 操作")
      const body = (action === "trust" ? trustSchema : bodySchema).safeParse(req.body)
      if (!body.success || !HOST_ID.test(req.params.hostId)) return reject(400, "请刷新主机信息后重试")
      const workspace = deps.loader.acpRegistry.workspace
      const before = workspace.read()
      if (before.status === "invalid") return reject(400, "主机配置无效，请先完成配置迁移")
      if (before.revision !== body.data.revision) return reject(409, "主机配置已变化，请刷新后重试")
      const host = before.hosts.find(item => item.id === req.params.hostId)
      if (!host) return reject(404, "主机不存在或无权访问")
      if (!canAccess(operator, host.ownerId)) return reject(404, "主机不存在或无权访问")
      if (host.kind !== "ssh") return reject(400, "仅支持已登记的 SSH 主机")
      try {
        const fingerprint = "fingerprint" in body.data && typeof body.data.fingerprint === "string" ? body.data.fingerprint : ""
        const result = action === "key" ? await service.publicKey(host)
          : action === "check" ? await service.check(host)
          : await service.trust(host, fingerprint)
        const latest = workspace.read()
        if (latest.revision !== before.revision) {
          // 操作期间这台主机被删除或改了地址：刚生成或确认的材料已不属于任何现有主机，清掉以免留下孤儿密钥目录。
          // 工作区读不出来时无法判断主机是否还在，此时不动任何文件。
          const current = latest.status === "ready" ? latest.hosts.find(item => item.id === req.params.hostId) : null
          if (latest.status === "ready" && !current) removeSshMaterial(service.configDir, host)
          // 端口显式填 22 与留空是同一份材料，不算地址变更。
          if (current && sshAddressKey(current) !== sshAddressKey(host)) removeSshMaterialOf(service.configDir, host)
          return reject(409, "操作期间主机配置已变化，请刷新后重新确认")
        }
        audit(200)
        return { ok: true, ...(result ?? {}), revision: before.revision }
      } catch (error) {
        audit(502)
        // 仅允许模块定义的操作建议，底层子进程输出不进入响应。
        const message = error instanceof Error && /^(这台主机|密钥登录|主机指纹|SSH |主机指纹已变化|无法取得主机指纹|无法解析 SSH 主机地址)/.test(error.message)
          ? error.message : "SSH 操作失败，请检查 OpenSSH 工具、主机地址、账号公钥和文件权限"
        return reply.code(502).send({ ok: false, error: message })
      }
    })
  }
}
