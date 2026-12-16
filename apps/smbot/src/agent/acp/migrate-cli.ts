/**
 * 助手工作区迁移命令行：默认只输出计划（dry-run），加 --apply 才会修改文件。
 *
 *   node dist/smbot/agent/acp/migrate-cli.js --base-dir <运行目录> [--admin-id <账号ID>] [--sessions-db <文件>] [--apply]
 *
 * 建议先停止服务、先看 dry-run，再执行 apply；被改写的文件会先备份到 eabot_config/backups/ 下。
 */
import path from "node:path"
import { pathToFileURL } from "node:url"
import { CONFIG_DIR_NAME, DATA_DIR_NAME, RUNTIME_FILES } from "../../paths.js"
import { applyAcpMigration, planAcpMigration } from "./migration.js"

export interface MigrationCliArgs { baseDir?: string; adminId?: number; sessionsDb?: string; apply: boolean; help: boolean }

export function parseMigrationArgs(argv: readonly string[]): MigrationCliArgs {
  const args: MigrationCliArgs = { apply: false, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith("--")) throw new Error(`${flag} 需要一个参数`)
      index += 1
      return next
    }
    if (flag === "--apply") args.apply = true
    else if (flag === "--help" || flag === "-h") args.help = true
    else if (flag === "--base-dir") args.baseDir = path.resolve(value())
    else if (flag === "--admin-id") {
      const id = Number(value())
      if (!Number.isSafeInteger(id) || id < 1) throw new Error("--admin-id 必须是正整数")
      args.adminId = id
    } else if (flag === "--sessions-db") args.sessionsDb = path.resolve(value())
    else throw new Error(`未知参数 ${flag}`)
  }
  return args
}

const USAGE = "用法：migrate-cli --base-dir <运行目录> [--admin-id <账号ID>] [--sessions-db <文件>] [--apply]（缺省只输出计划，不修改文件）"

export function runMigrationCli(argv: readonly string[], log: (text: string) => void = (text) => process.stdout.write(text)): number {
  let args: MigrationCliArgs
  try {
    args = parseMigrationArgs(argv)
  } catch (error) {
    log(`${(error as Error).message}\n${USAGE}\n`)
    return 2
  }
  if (args.help || !args.baseDir) {
    log(`${USAGE}\n`)
    return args.help ? 0 : 2
  }
  const input = {
    configDir: path.join(args.baseDir, CONFIG_DIR_NAME),
    sessionsDb: args.sessionsDb ?? path.join(args.baseDir, DATA_DIR_NAME, RUNTIME_FILES.sessions_db),
    ...(args.adminId === undefined ? {} : { adminId: args.adminId }),
  }
  try {
    const plan = planAcpMigration(input)
    if (!args.apply) {
      log(`${JSON.stringify({ mode: "dry-run", ...plan }, null, 2)}\n`)
      return 0
    }
    const result = applyAcpMigration(input, plan)
    log(`${JSON.stringify({ mode: "apply", ok: result.ok, changed: result.changed, backupDir: result.backupDir, removedSessions: result.removedSessions, unboundRoles: result.unboundRoles, partial: result.partial ?? false, error: result.error ?? null }, null, 2)}\n`)
    return result.ok ? 0 : 1
  } catch (error) {
    log(`${JSON.stringify({ mode: args.apply ? "apply" : "dry-run", ok: false, error: (error as Error).message }, null, 2)}\n`)
    return 1
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runMigrationCli(process.argv.slice(2))
}
