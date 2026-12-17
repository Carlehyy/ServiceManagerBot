/**
 * 构建单文件 EXE：TypeScript → esbuild → Node SEA → postject 注入。
 *
 * 产物：
 *   apps/smbot-daemon/release/smbot-daemon.exe  自包含控制台程序（目标机无需安装 Node）
 *   apps/smbot-daemon/release/release.json      版本、SHA-256、大小，平台据此提供下载与升级
 *
 * 为什么不用 `npx esbuild`：npx 会去解析注册表，离线或代理环境下会卡住；直接用仓库里已安装的
 * esbuild 二进制等价且更快。SEA 阶段的路径是相对 cwd 解析的，所以这一步必须切到 daemon 目录。
 */
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const repoRoot = join(root, "..", "..")
const buildDir = join(root, "build")
const releaseDir = join(root, "release")
const bundle = join(buildDir, "smbot-daemon.cjs")
const blob = join(buildDir, "sea-prep.blob")
const exe = join(releaseDir, "smbot-daemon.exe")
const SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2"

const esbuild = join(repoRoot, "node_modules", "esbuild", "bin", "esbuild")
const postject = join(repoRoot, "node_modules", "postject", "dist", "cli.js")

function run(file, args, options = {}) {
  console.log(`> ${file} ${args.join(" ")}`)
  execFileSync(file, args, { stdio: "inherit", cwd: options.cwd ?? repoRoot })
}

function readVersion() {
  const source = readFileSync(join(root, "src", "version.ts"), "utf8")
  const match = /DAEMON_VERSION\s*=\s*"([^"]+)"/.exec(source)
  if (match === null) throw new Error("无法从 src/version.ts 读取版本号")
  return match[1]
}

if (!existsSync(esbuild)) throw new Error(`找不到 esbuild：${esbuild}（请在仓库根目录执行 npm install）`)
if (!existsSync(postject)) throw new Error(`找不到 postject：${postject}`)

rmSync(buildDir, { recursive: true, force: true })
rmSync(releaseDir, { recursive: true, force: true })
mkdirSync(buildDir, { recursive: true })
mkdirSync(releaseDir, { recursive: true })

const version = readVersion()
console.log(`构建 ServiceManagerBot Daemon ${version}`)

// 所有依赖必须打进 bundle：SEA 环境里没有 node_modules。
// bufferutil / utf-8-validate 是 ws 的可选加速依赖，未安装时 ws 自己会回退，标成 external 才能打包。
run(process.execPath, [
  esbuild,
  join("apps", "smbot-daemon", "src", "main.ts"),
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--target=node22",
  "--external:bufferutil",
  "--external:utf-8-validate",
  `--outfile=${join("apps", "smbot-daemon", "build", "smbot-daemon.cjs")}`,
  "--log-level=warning",
])

// 生成 SEA 载荷。`sea-config.json` 里的 main/output 是相对 cwd 解析的，所以这一步切到 daemon 目录。
run(process.execPath, ["--experimental-sea-config", "sea-config.json"], { cwd: root })

copyFileSync(process.execPath, exe)
console.log(`已复制 Node 运行时：${exe}`)

run(process.execPath, [postject, exe, "NODE_SEA_BLOB", blob, "--sentinel-fuse", SENTINEL_FUSE])

const bytes = readFileSync(exe)
const release = {
  version,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  size: statSync(exe).size,
  builtAt: new Date().toISOString(),
}
writeFileSync(join(releaseDir, "release.json"), `${JSON.stringify(release, null, 2)}\n`, "utf8")

console.log("")
console.log(`单文件 EXE：${exe}`)
console.log(`版本 ${release.version} 大小 ${release.size} 字节`)
console.log(`SHA-256 ${release.sha256}`)
console.log(`发布清单：${join(releaseDir, "release.json")}`)
