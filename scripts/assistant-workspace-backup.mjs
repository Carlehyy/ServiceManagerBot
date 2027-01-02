// Offline maintenance only. No server, session, gateway or account setup.
const usage = [
  "node scripts/assistant-workspace-backup.mjs backup <base> <isolated|shared> <new-archive>",
  "node scripts/assistant-workspace-backup.mjs verify <archive> <sha256>",
  "node scripts/assistant-workspace-backup.mjs restore <new-base> <archive> <sha256> <new-root>",
].join("\n")

const [command, ...args] = process.argv.slice(2)
if (command === "--help" || command === "-h") {
  console.log(usage)
} else if (!((command === "backup" && args.length === 3) || (command === "verify" && args.length === 2) ||
             (command === "restore" && args.length === 4))) {
  process.exitCode = 2
  console.error(usage)
} else {
  let tools
  try {
    tools = await import("../dist/smbot/personal-assistant/folder-backup.js")
    const run = command === "backup" ? tools.backupWorkspace :
      command === "verify" ? tools.verifyWorkspaceBackup : tools.restoreWorkspace
    const result = run(...args)
    console.log(JSON.stringify({ command, ...result }))
  } catch (error) {
    process.exitCode = 1
    console.error(!tools ? "请先安装依赖并构建当前版本。" :
      error instanceof tools.BackupError ? error.message : "操作失败，请检查停服状态、路径、权限、账号、密钥和数据完整性。")
  }
}
