/**
 * 助手配置与 WeLink 凭据密文的事务保存入口。
 * 保存前不做任何可见修改：大小校验、主密钥生成、密文计算、文档校验全部在内存完成，最后一次性提交两个文件。
 * 任何一步失败都不写盘，磁盘上保持保存前的字节。
 */
import { rmSync } from "node:fs"
import path from "node:path"
import { AcpSecretStore, AcpSecretError, ACP_SECRETS_FILE, type SecretDocument } from "./secrets.js"
import { ACP_AGENT_ID, ACP_WORKSPACE_FILE, WORKSPACE_MAX_BYTES, serializeWorkspace, type WorkspaceData } from "./workspace.js"
import { commitWorkspaceFiles, type CommitResult, type CommitTarget } from "./workspace-journal.js"
import { sshIdentityPaths } from "./ssh-identity.js"

export type SecretsMutation = (doc: SecretDocument) => SecretDocument

/** 提交被拒绝的原因码（写入阶段的错误码沿用 workspace-journal）。 */
export type WorkspaceCommitErrorCode =
  | "acp_workspace_write_failed" | "acp_workspace_commit_pending" | "acp_journal_recovery_failed"
  | "acp_workspace_too_large" | "acp_secrets_invalid" | "acp_secrets_unreadable" | "acp_welink_identity_invalid"
  | "acp_master_key_invalid" | "acp_master_key_unreadable" | "acp_master_key_unavailable"

export type WorkspaceCommitResult = CommitResult | {
  ok: false
  status: 400 | 409 | 503
  error: "acp_workspace_too_large" | "acp_secrets_invalid" | "acp_secrets_unreadable" | "acp_welink_identity_invalid"
    | "acp_master_key_invalid" | "acp_master_key_unreadable" | "acp_master_key_unavailable"
  partial: false
}

const KEY_ERRORS: ReadonlySet<string> = new Set(["acp_master_key_invalid", "acp_master_key_unreadable", "acp_master_key_unavailable"])

/**
 * 凭据相关的失败：请求本身的问题回 400；密文文件损坏回 409；密文文件读不了、主密钥不可用回 503。
 * 主密钥问题单独成码，提示检查服务运行账号与密钥文件——不能引导任何人删掉密文或换密钥，那会让已保存的凭据永久丢失。
 */
function failure(error: unknown): WorkspaceCommitResult {
  const code = error instanceof AcpSecretError ? error.code : ""
  if (code === "acp_welink_identity_invalid") return { ok: false, status: 400, error: code, partial: false }
  if (KEY_ERRORS.has(code)) return { ok: false, status: 503, error: code as "acp_master_key_invalid" | "acp_master_key_unreadable" | "acp_master_key_unavailable", partial: false }
  if (code === "acp_secrets_unreadable") return { ok: false, status: 503, error: code, partial: false }
  return { ok: false, status: 409, error: "acp_secrets_invalid", partial: false }
}

/**
 * 助手配置与凭据密文同成同败。secrets 在内存里由旧密文文档算出新文档；
 * 配置超限、密文文件损坏、主密钥不可用或任一文件写入失败时整体不生效（已替换的文件同步恢复旧字节）。
 */
export function commitWorkspace(
  configDir: string,
  next: WorkspaceData,
  secrets?: SecretsMutation,
  store: AcpSecretStore = new AcpSecretStore(configDir),
): WorkspaceCommitResult {
  const bytes = Buffer.from(serializeWorkspace(next), "utf8")
  // 成员分区合并后的整体同样受上限约束：超限的文件下次读取会整份判为无效，所有助手都拉不起来，所以必须在写盘前拒绝。
  if (bytes.length > WORKSPACE_MAX_BYTES) return { ok: false, status: 400, error: "acp_workspace_too_large", partial: false }
  const targets: CommitTarget[] = [{ path: path.join(configDir, ACP_WORKSPACE_FILE), next: bytes }]
  if (secrets) {
    let doc: SecretDocument
    try {
      doc = secrets(store.load())
    } catch (error) {
      return failure(error)
    }
    try {
      targets.push({ path: path.join(configDir, ACP_SECRETS_FILE), next: store.bytes(doc) })
    } catch (error) {
      return failure(error)
    }
  }
  return commitWorkspaceFiles(configDir, targets)
}

/** 删除材料目录。保存前刚拉起的助手可能还握着旧地址的私钥，Windows 上文件占用解除得稍晚，带重试。 */
function removeSshDir(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    return true
  } catch {
    return false
  }
}

/** 主机删除成功后清理平台为它生成的 SSH 密钥与已知主机记录：只删配置目录内的本地文件，不触碰远端。 */
export function removeSshMaterial(configDir: string, host: { ownerId: number; id: string }): boolean {
  if (!ACP_AGENT_ID.test(host.id) || !Number.isSafeInteger(host.ownerId) || host.ownerId < 1) return false
  return removeSshDir(path.join(configDir, "acp-ssh", String(host.ownerId), host.id))
}

/**
 * 主机地址或端口变更后清理旧地址的 SSH 材料：只删该地址对应的子目录，同一主机其它地址的材料不受影响。
 * 材料按“成员 + 主机 + 地址”分目录，旧地址的私钥与信任记录此后不再参与任何连接，留着只会成为陈旧密钥。
 */
export function removeSshMaterialOf(configDir: string, host: { ownerId: number; id: string; target: string; port?: number }): boolean {
  try { return removeSshDir(path.dirname(sshIdentityPaths(configDir, host).identityFile)) } catch { return false }
}
