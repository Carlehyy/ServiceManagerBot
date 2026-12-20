/**
 * 存量的第二个管理员。管理员只有系统保留的 admin 一个，创建接口不再出管理员；
 * 但旧数据里可能已有 role=admin 的行，鉴权与各项保护必须继续对它们成立。
 * 测试需要这样的账号时直接写进账号文件（等同带外数据），不经过创建接口。
 */
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { USERS_FILE, hashPassword, type AuthService } from "../../src/admin/auth.js"

export interface LegacyAdminOptions {
  password: string
  /** true 时停在「初始密码待修改」状态：用它登录得到的就是待首次改密的会话。 */
  mustChangePassword?: boolean
}

/** 在账号文件末尾追加一个 role=admin 的行，返回它的 ID。 */
export function appendLegacyAdmin(auth: AuthService, configDir: string, username: string, options: LegacyAdminOptions): number {
  // 内置 admin 是首次读取时才种入的：先读一次，保证账号文件已经存在。
  auth.listPlatformAccounts()
  const file = path.join(configDir, USERS_FILE)
  const rows = JSON.parse(readFileSync(file, "utf8")) as { users: Array<Record<string, unknown>> }
  const id = Math.max(0, ...rows.users.map((row) => Number(row.id))) + 1
  const now = new Date().toISOString()
  rows.users.push({
    id, username, name: `存量管理员${id}`, email: `${username}@example.com`, role: "admin", enabled: true,
    passwordHash: hashPassword(options.password),
    mustChangePassword: options.mustChangePassword === true,
    credentialsVersion: 0, createdAt: now, updatedAt: now,
  })
  writeFileSync(file, JSON.stringify(rows))
  return id
}
