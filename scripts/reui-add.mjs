#!/usr/bin/env node
// 用项目锁定的 shadcn CLI 安装 shadcn/ui 与 ReUI（@reui/*）组件。
// 用法：npm run reui -- add <组件...> [--yes] [--dry-run]
// 做三件事：不经过公司代理并保持证书校验；使用 node_modules 里锁定的 CLI 版本；
// 把 CLI 落在仓库根 src/ 或 @/ 下的文件归位到 apps/web/src/。
//
// 组件文件以注册表为准、不允许手改（见 DESIGN.md），所以总是覆盖同名文件：
// 否则 CLI 会在依赖有更新时弹出“是否覆盖”的交互确认，在代理等无人值守环境里装到一半就中止。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, renameSync, rmdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const webSrc = join(root, 'apps', 'web', 'src')
const args = process.argv.slice(2)
if (args.length === 0) {
  console.error('用法：npm run reui -- add <组件...> [--yes] [--dry-run]')
  process.exit(2)
}

const env = { ...process.env }
for (const key of Object.keys(env)) {
  if (/^(https?|all)_proxy$/i.test(key) || key === 'NODE_TLS_REJECT_UNAUTHORIZED') delete env[key]
}

const dryRun = args.includes('--dry-run')
const isAdd = args[0] === 'add'
if (isAdd && !dryRun && !args.includes('--overwrite')) args.push('--overwrite')

const run = spawnSync(process.execPath, [join(root, 'node_modules', 'shadcn', 'dist', 'index.js'), ...args], {
  cwd: root,
  env,
  stdio: 'inherit',
})
if (run.error) {
  console.error(run.error.message)
  process.exit(1)
}
if (run.status !== 0) process.exit(run.status ?? 1)
if (!isAdd || dryRun) process.exit(0)

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)],
  )
// 标准组件按根 tsconfig.json 的 paths 解析到 apps/web/src/；不带别名前缀的目标（ReUI 原语）
// CLI 固定加上 src/，会落到仓库根的 src/components/reui/，这里归位。
const strayRoots = [join(root, 'src', 'components'), join(root, 'src', 'hooks'), join(root, '@')]
const moved = []
const prunedDirs = []
for (const strayRoot of strayRoots) {
  if (!existsSync(strayRoot)) continue
  const base = strayRoot === join(root, '@') ? strayRoot : join(root, 'src')
  for (const from of walk(strayRoot)) {
    const to = join(webSrc, relative(base, from))
    mkdirSync(dirname(to), { recursive: true })
    renameSync(from, to)
    moved.push(relative(root, to))
    prunedDirs.push(dirname(from))
  }
}
// 清掉搬空后留下的目录，最多退到仓库根的 src/（那里还有其它内容）。
for (let dir of new Set(prunedDirs)) {
  while (dir.startsWith(join(root, 'src')) && dir !== join(root, 'src') && existsSync(dir) && readdirSync(dir).length === 0) {
    rmdirSync(dir)
    dir = dirname(dir)
  }
  if (dir === join(root, '@') && existsSync(dir) && readdirSync(dir).length === 0) rmdirSync(dir)
}
if (moved.length > 0) console.log(`\n已归位到 apps/web/src/：\n  ${moved.join('\n  ')}`)
