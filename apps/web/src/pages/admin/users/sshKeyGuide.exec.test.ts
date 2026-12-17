// 这个测试要启动真实的 PowerShell 和 Bash，所以单独引入 Node 的类型；前端其余代码不依赖 Node。
/// <reference types="node" />
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  LINUX_SSH_SERVER_COMMANDS, WINDOWS_ADMIN_PROBE, WINDOWS_ELEVATION_PROBE, linuxAuthorizeCommand,
  windowsAuthorizeCommand, windowsSshServerCommand,
} from './sshKeyGuide'

/**
 * 把生成的命令原样放进真实的 PowerShell / Bash 执行，验证的是最终交给用户的那段文本。
 * 所有写文件的用例都先把用户目录和 ProgramData 指到临时目录里的沙箱；脚本开头再核对一次，没覆盖到就中止，
 * 不碰真实的用户目录和系统目录。开启 SSH 服务的命令会改系统，只做语法解析，不执行。
 */
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExampleExmp smbot-7-lab'
const EXISTING = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExistingKeyExistingKeyExistingKeyExistingKeyEx someone-else'
const TIMEOUT = 60_000
const POWERSHELL = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']
const clean = (text: string | null | undefined) => (text ?? '').replace(/^\uFEFF/, '')

type Env = Record<string, string | undefined>

function makeSandbox(): string {
  const sandbox = mkdtempSync(path.join(tmpdir(), 'smbot-keyguide-'))
  if (!sandbox.startsWith(path.resolve(tmpdir()) + path.sep)) throw new Error(`沙箱不在临时目录内：${sandbox}`)
  return sandbox
}

function powershell(source: string, env: Env = process.env) {
  const result = spawnSync('powershell.exe', [...POWERSHELL, Buffer.from(source, 'utf16le').toString('base64')], {
    env, encoding: 'utf8', windowsHide: true, timeout: TIMEOUT,
  })
  return { code: result.status, stdout: clean(result.stdout), stderr: clean(result.stderr) }
}

/** 命令里探测 SSH 服务的那一句。测试机上没法真的启停一个服务，只能把它换成字面值来覆盖各个分支。 */
const SSHD_PROBE = 'Get-Service sshd -ErrorAction SilentlyContinue'

function runWindows(
  dir: string,
  role: 'standard' | 'admin-elevated' | 'admin-not-elevated' | 'real',
  sshd: 'running' | 'stopped' | 'missing' | 'real' = 'running',
) {
  const profile = path.join(dir, 'profile')
  const programData = path.join(dir, 'programdata')
  const userFile = path.join(profile, '.ssh', 'authorized_keys')
  const adminFile = path.join(programData, 'ssh', 'administrators_authorized_keys')
  const command = windowsAuthorizeCommand(KEY)!
  expect(command).toContain(WINDOWS_ADMIN_PROBE)
  expect(command).toContain(WINDOWS_ELEVATION_PROBE)
  expect(command).toContain(SSHD_PROBE)
  // 账号类型和窗口权限在测试机上没法随意切换：把这两句探测换成字面量来覆盖各个分支。上面已断言原文存在，换掉的确实是它们。
  let script = role === 'real' ? command : command
    .replace(WINDOWS_ADMIN_PROBE, `$isAdmin = $${role !== 'standard'}`)
    .replace(WINDOWS_ELEVATION_PROBE, `$elevated = $${role === 'admin-elevated'}`)
  // missing：没有叫 sshd 的服务（这台电脑没装 OpenSSH 服务器）；stopped：装了但没启动。
  if (sshd !== 'real') script = script.replace(SSHD_PROBE, sshd === 'missing' ? '$null' : `@{ Status = '${sshd === 'running' ? 'Running' : 'Stopped'}' }`)
  const source = [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    // 与用户真实的控制台窗口一致：出错只显示一行，不中止。命令自己负责在出错时不说“已完成”。
    "$ErrorActionPreference = 'Continue'",
    "$ProgressPreference = 'SilentlyContinue'",
    `if (-not $env:USERPROFILE.StartsWith('${profile}', [StringComparison]::OrdinalIgnoreCase) -or -not $env:ProgramData.StartsWith('${programData}', [StringComparison]::OrdinalIgnoreCase)) { throw 'sandbox environment not applied' }`,
    script,
    `if (Test-Path -LiteralPath '${adminFile}') { Write-Output ('ACL=' + (((Get-Acl -LiteralPath '${adminFile}').Access | ForEach-Object { $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value }) -join ',')) }`,
  ].join('\n')
  const env: Env = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (name.toUpperCase() !== 'USERPROFILE' && name.toUpperCase() !== 'PROGRAMDATA') env[name] = value
  }
  env.USERPROFILE = profile
  env.ProgramData = programData
  return { ...powershell(source, env), userFile, adminFile }
}

/** 一次 PowerShell 调用解析多段文本，返回每一段的语法错误（用与系统语言无关的错误编号）。 */
function parseAll(dir: string, sources: string[]): string[][] {
  const file = path.join(dir, 'sources.json')
  writeFileSync(file, JSON.stringify(sources), 'utf8')
  const result = powershell([
    `$parsed = Get-Content -LiteralPath '${file}' -Raw -Encoding UTF8 | ConvertFrom-Json`,
    'foreach ($source in $parsed) {',
    '  $tokens = $null; $errors = $null',
    '  [void][System.Management.Automation.Language.Parser]::ParseInput($source, [ref]$tokens, [ref]$errors)',
    '  Write-Output ("ITEMS=" + @($errors).Count)',
    '  $errors | ForEach-Object { Write-Output ("ERR=" + $_.ErrorId) }',
    '}',
  ].join('\n'))
  rmSync(file, { force: true })
  if (result.code !== 0) throw new Error(result.stderr)
  const groups: string[][] = []
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.startsWith('ITEMS=')) groups.push([])
    else if (line.startsWith('ERR=')) groups.at(-1)!.push(line.slice(4))
  }
  expect(groups).toHaveLength(sources.length)
  return groups
}

function findBash(): string | null {
  if (process.platform !== 'win32') return 'bash'
  const roots = [process.env.ProgramFiles ?? 'C:\\Program Files', process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)']
  const candidates = roots.flatMap(root => [path.join(root, 'Git', 'usr', 'bin', 'bash.exe'), path.join(root, 'Git', 'bin', 'bash.exe')])
  return candidates.find(candidate => existsSync(candidate)) ?? null
}

const toPosix = (windowsPath: string) => `/${windowsPath[0]!.toLowerCase()}${windowsPath.slice(2).replace(/\\/g, '/')}`
const BASH = findBash()
const SYSTEMD_CHECK = '[ -d /run/systemd/system ]'

/** 假的 chmod：把收到的参数记到 $HOME/chmod.log，可以按需要让某一次调用失败。 */
function writeFakeChmod(dir: string, mode: 'ok' | 'fail-700' | 'fail-600') {
  mkdirSync(dir, { recursive: true })
  const ending = mode === 'fail-700' ? 'exit 1' : mode === 'fail-600' ? '[ "$1" = 600 ] && exit 1\nexit 0' : 'exit 0'
  writeFileSync(path.join(dir, 'chmod'), ['#!/bin/sh', `printf '%s\\n' "$*" >> "$HOME/chmod.log"`, ending, ''].join('\n'))
}

function runLinux(sandbox: string, home: string, options: {
  tail?: string
  systemd?: 'running' | 'stopped'
  chmod?: 'ok' | 'fail-700' | 'fail-600'
} = {}) {
  if (!BASH) throw new Error('没有可用的 Bash')
  let command = linuxAuthorizeCommand(KEY)!
  let chmodLog = ''
  const setup: string[] = []
  if (options.systemd) {
    // Git Bash 里没有 systemd：把判断 systemd 的那个目录换到沙箱里，再在 PATH 最前面放一个假的 systemctl，覆盖两个分支。
    const marker = path.join(sandbox, 'systemd-dir')
    const bin = path.join(sandbox, 'systemd-bin')
    mkdirSync(marker, { recursive: true })
    mkdirSync(bin, { recursive: true })
    // 第二个服务名才返回“在运行”：顺便验证逐个尝试确实会走到 sshd.service。
    writeFileSync(path.join(bin, 'systemctl'), options.systemd === 'running'
      ? '#!/bin/sh\n[ "$3" = sshd.service ] && exit 0\nexit 3\n'
      : '#!/bin/sh\nexit 3\n')
    expect(command).toContain(SYSTEMD_CHECK)
    command = command.replace(SYSTEMD_CHECK, `[ -d '${toPosix(marker)}' ]`)
    setup.push(`PATH='${toPosix(bin)}':"$PATH"`)
  }
  if (options.chmod) {
    // Git Bash 没有真实的权限位：stat 报出来的数字只反映当前进程的 umask，验证不了 chmod 的结果。
    // 换成会记下参数、也可以故意失败的 chmod，验证命令对这两个位置调用了正确的 chmod，并且失败会被发现。
    // 每次用例各用一个目录：上一个用例留下的假命令不会串到下一个用例里。
    const bin = path.join(sandbox, `chmod-bin-${options.chmod}`)
    writeFakeChmod(bin, options.chmod)
    chmodLog = path.join(home, 'chmod.log')
    setup.push(`PATH='${toPosix(bin)}':"$PATH"`)
  }
  const script = [
    `case "$HOME" in *'${path.basename(sandbox)}'*) ;; *) echo 'sandbox environment not applied' >&2; exit 99 ;; esac`,
    ...setup,
    command,
    options.tail ?? '',
  ].join('\n')
  const result = spawnSync(BASH, ['--noprofile', '--norc', '-c', script], {
    env: { ...process.env, HOME: toPosix(home) }, encoding: 'utf8', windowsHide: true, timeout: TIMEOUT,
  })
  return {
    code: result.status, stdout: clean(result.stdout), stderr: clean(result.stderr),
    file: path.join(home, '.ssh', 'authorized_keys'),
    chmodCalls: chmodLog && existsSync(chmodLog) ? readFileSync(chmodLog, 'utf8').trim().split('\n') : [],
  }
}

describe.skipIf(process.platform !== 'win32')('Windows 授权命令的真实执行', () => {
  let sandbox = ''
  beforeAll(() => { sandbox = makeSandbox() })
  afterAll(() => { if (sandbox) rmSync(sandbox, { recursive: true, force: true }) })

  it('生成的命令没有语法错误；开启 SSH 服务的命令只解析、不执行', () => {
    expect(windowsSshServerCommand(22)).toContain('Add-WindowsCapability')
    expect(parseAll(sandbox, [windowsAuthorizeCommand(KEY)!, windowsSshServerCommand(22), windowsSshServerCommand(2222)])).toEqual([[], [], []])
  }, TIMEOUT)

  it('逐行粘贴时，任何一行结束处要么语句完整，要么还在一个大括号或 try 块里面：不会有哪一行被当成完整命令提前执行', () => {
    const source = windowsAuthorizeCommand(KEY)!.split('\n')
    expect(source.every(line => line.trim() !== '')).toBe(true)
    // 从 if 那一行起才允许“还没写完”，之前每一行都必须自成一个语句。
    const open = source.findIndex(line => line.trimEnd().endsWith('{'))
    expect(open).toBeGreaterThan(0)
    const groups = parseAll(sandbox, source.map((_, index) => source.slice(0, index + 1).join('\n')))
    const incomplete = ['MissingEndCurlyBrace', 'MissingCatchOrFinally']
    groups.forEach((errors, index) => {
      expect(errors.filter(id => !incomplete.includes(id)), `到第 ${index + 1} 行`).toEqual([])
      if (index < open) expect(errors, `到第 ${index + 1} 行`).toEqual([])
    })
  }, TIMEOUT)

  it('标准账号：只写当前账号的 authorized_keys，最后说“已完成”', () => {
    const run = runWindows(path.join(sandbox, 'standard'), 'standard')
    expect(run.code).toBe(0)
    expect(run.stderr).not.toMatch(/Exception|FullyQualifiedErrorId|sandbox environment|警告|WARNING/)
    expect(readFileSync(run.userFile, 'utf8')).toBe(`${KEY}\r\n`)
    expect(existsSync(run.adminFile)).toBe(false)
    expect(run.stdout).toContain('当前登录的账号：')
    expect(run.stdout).toContain('已完成')
    expect(run.stdout).not.toContain('ACL=')
  }, TIMEOUT)

  it('管理员且窗口已提权：两个位置都写入，管理员公钥文件只保留管理员与系统', () => {
    const run = runWindows(path.join(sandbox, 'elevated'), 'admin-elevated')
    expect(run.code).toBe(0)
    expect(run.stderr).not.toMatch(/Exception|FullyQualifiedErrorId|sandbox environment|警告|WARNING/)
    expect(readFileSync(run.userFile, 'utf8')).toBe(`${KEY}\r\n`)
    expect(readFileSync(run.adminFile, 'utf8')).toBe(`${KEY}\r\n`)
    expect(run.stdout.match(/ACL=(\S*)/)?.[1]?.split(',').sort()).toEqual(['S-1-5-18', 'S-1-5-32-544'])
    expect(run.stdout).toContain('已完成')
  }, TIMEOUT)

  it('管理员但窗口没有提权：什么都不写，并提示改用管理员窗口', () => {
    const run = runWindows(path.join(sandbox, 'not-elevated'), 'admin-not-elevated')
    expect(run.code).toBe(0)
    expect(run.stderr).not.toMatch(/Exception|FullyQualifiedErrorId|sandbox environment/)
    expect(existsSync(run.userFile)).toBe(false)
    expect(existsSync(run.adminFile)).toBe(false)
    expect(run.stderr).toContain('管理员权限')
    expect(run.stderr).toContain('终端(管理员)')
    expect(run.stdout).not.toContain('已完成')
  }, TIMEOUT)

  it('已有内容逐字节保留，缺结尾换行先补上，重复执行不会再写一遍', () => {
    const dir = path.join(sandbox, 'existing')
    const first = runWindows(dir, 'standard')
    mkdirSync(path.dirname(first.userFile), { recursive: true })
    writeFileSync(first.userFile, EXISTING)
    const second = runWindows(dir, 'standard')
    expect(second.code).toBe(0)
    expect(readFileSync(second.userFile, 'latin1')).toBe(`${EXISTING}\r\n${KEY}\r\n`)
    const third = runWindows(dir, 'standard')
    expect(third.code).toBe(0)
    expect(readFileSync(third.userFile, 'latin1')).toBe(`${EXISTING}\r\n${KEY}\r\n`)
  }, TIMEOUT)

  it('SSH 服务装了但没在运行：公钥照常写入，提示先开启服务，并且不说“已完成”', () => {
    const run = runWindows(path.join(sandbox, 'sshd-stopped'), 'standard', 'stopped')
    expect(run.code).toBe(0)
    expect(run.stderr).not.toMatch(/Exception|FullyQualifiedErrorId|sandbox environment/)
    expect(readFileSync(run.userFile, 'utf8')).toBe(`${KEY}\r\n`)
    expect(run.stderr).toContain('公钥已写入，但 SSH 服务没有在运行。')
    expect(run.stderr).not.toContain('还没有安装 SSH 服务')
    expect(run.stderr).toContain('目标电脑还没开启 SSH 服务？')
    expect(run.stdout).not.toContain('已完成')
  }, TIMEOUT)

  it('没有安装 SSH 服务（Windows 的默认状态）：提示“还没有安装”而不是“没有在运行”，同样指回平台的开启方法', () => {
    const run = runWindows(path.join(sandbox, 'no-sshd'), 'standard', 'missing')
    expect(run.code).toBe(0)
    expect(run.stderr).not.toMatch(/Exception|FullyQualifiedErrorId|sandbox environment/)
    expect(readFileSync(run.userFile, 'utf8')).toBe(`${KEY}\r\n`)
    expect(run.stderr).toContain('公钥已写入，但这台电脑还没有安装 SSH 服务（OpenSSH 服务器）。')
    expect(run.stderr).not.toContain('SSH 服务没有在运行')
    expect(run.stderr).toContain('目标电脑还没开启 SSH 服务？')
    expect(run.stdout).not.toContain('已完成')
  }, TIMEOUT)

  it('写不进去时不说“已完成”：出错只提示一次，告诉用户没有完成', () => {
    const dir = path.join(sandbox, 'blocked')
    // 让 ~/.ssh 是一个普通文件：创建目录这一步就会失败。
    mkdirSync(path.join(dir, 'profile'), { recursive: true })
    writeFileSync(path.join(dir, 'profile', '.ssh'), 'not a directory')
    const run = runWindows(dir, 'standard')
    expect(run.code).toBe(0)
    expect(run.stderr).not.toMatch(/sandbox environment|FullyQualifiedErrorId/)
    expect(run.stdout).not.toContain('已完成')
    expect(run.stderr.match(/没有完成：写入公钥时出错/g)).toHaveLength(1)
    // 写入失败后不再检查服务：不会再冒出一句与事实不符的“公钥已写入，但……”。
    expect(run.stderr).not.toContain('公钥已写入')
  }, TIMEOUT)

  it('不做任何替换的生成命令也能原样跑通', () => {
    const run = runWindows(path.join(sandbox, 'real'), 'real', 'real')
    expect(run.code).toBe(0)
    expect(run.stderr).not.toMatch(/Exception|FullyQualifiedErrorId|sandbox environment/)
    expect(run.stdout).toContain('当前登录的账号：')
    // 这台机器上的账号是不是管理员、窗口有没有提权、有没有叫 sshd 的服务都不影响结论：两种结局都必须是干净的。
    if (run.stderr.includes('管理员权限')) {
      expect(existsSync(run.userFile)).toBe(false)
      expect(existsSync(run.adminFile)).toBe(false)
    } else {
      expect(readFileSync(run.userFile, 'utf8')).toContain(KEY)
      expect(run.stdout.includes('已完成') || run.stderr.includes('SSH 服务没有在运行') || run.stderr.includes('还没有安装 SSH 服务')).toBe(true)
    }
  }, TIMEOUT)
})

describe.skipIf(!BASH)('Linux 授权命令的真实执行', () => {
  let sandbox = ''
  beforeAll(() => { sandbox = makeSandbox() })
  afterAll(() => { if (sandbox) rmSync(sandbox, { recursive: true, force: true }) })

  it('生成的命令与开启 SSH 服务的命令都只做语法检查；命令里没有空行', () => {
    if (!BASH) throw new Error('没有可用的 Bash')
    const command = linuxAuthorizeCommand(KEY)!
    expect(command.split('\n').every(line => line.trim() !== '')).toBe(true)
    for (const source of [command, ...LINUX_SSH_SERVER_COMMANDS.map(item => item.command)]) {
      const check = spawnSync(BASH, ['-n', '-c', source], { encoding: 'utf8', windowsHide: true, timeout: TIMEOUT })
      expect(clean(check.stderr)).toBe('')
      expect(check.status).toBe(0)
    }
  }, TIMEOUT)

  it('没有 .ssh 时创建目录和文件；执行后终端的 umask 没有被改动', () => {
    const home = path.join(sandbox, 'fresh')
    mkdirSync(home, { recursive: true })
    const run = runLinux(sandbox, home, { tail: 'umask' })
    expect(run.code, run.stderr).toBe(0)
    expect(readFileSync(run.file, 'utf8')).toBe(`${KEY}\n`)
    expect(run.stdout).toContain('已完成')
    // 命令跑在子 shell 里：收紧过的 umask 不会留在用户的终端里。
    expect(run.stdout).not.toContain('0077')
  }, TIMEOUT)

  it('对 ~/.ssh 和 authorized_keys 调用 chmod 700 与 600；任何一次失败都不说“已完成”', () => {
    const cases = [
      { mode: 'ok' as const, calls: 2, done: true },
      { mode: 'fail-700' as const, calls: 1, done: false },
      { mode: 'fail-600' as const, calls: 2, done: false },
    ]
    for (const item of cases) {
      const home = path.join(sandbox, `chmod-${item.mode}`)
      mkdirSync(home, { recursive: true })
      const run = runLinux(sandbox, home, { chmod: item.mode })
      expect(run.code, run.stderr).toBe(0)
      expect(readFileSync(run.file, 'utf8'), item.mode).toBe(`${KEY}\n`)
      expect(run.chmodCalls, item.mode).toEqual([
        `700 ${toPosix(home)}/.ssh`,
        `600 ${toPosix(home)}/.ssh/authorized_keys`,
      ].slice(0, item.calls))
      expect(run.stdout.includes('已完成'), item.mode).toBe(item.done)
      expect(run.stdout.includes('没有完成'), item.mode).toBe(!item.done)
    }
  }, TIMEOUT)

  it('已有文件缺结尾换行时先补换行，重复执行不会再写一遍', () => {
    const home = path.join(sandbox, 'existing')
    mkdirSync(path.join(home, '.ssh'), { recursive: true })
    const file = path.join(home, '.ssh', 'authorized_keys')
    writeFileSync(file, EXISTING)
    const first = runLinux(sandbox, home)
    expect(first.code, first.stderr).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(`${EXISTING}\n${KEY}\n`)
    const second = runLinux(sandbox, home)
    expect(second.code, second.stderr).toBe(0)
    expect(readFileSync(file, 'utf8')).toBe(`${EXISTING}\n${KEY}\n`)
  }, TIMEOUT)

  it('写不进去时明确说“没有完成”，不显示“已完成”', () => {
    const home = path.join(sandbox, 'blocked')
    // 让 ~/.ssh 是一个普通文件：建目录、写文件、改权限都会失败。
    mkdirSync(home, { recursive: true })
    writeFileSync(path.join(home, '.ssh'), 'not a directory')
    const run = runLinux(sandbox, home)
    expect(run.stdout).toContain('没有完成')
    expect(run.stdout).not.toContain('已完成')
  }, TIMEOUT)

  it('由 systemd 管理的电脑上服务没有运行：公钥照常写入，提示先开启服务', () => {
    const home = path.join(sandbox, 'systemd-stopped')
    mkdirSync(home, { recursive: true })
    const run = runLinux(sandbox, home, { systemd: 'stopped' })
    expect(run.code, run.stderr).toBe(0)
    expect(readFileSync(run.file, 'utf8')).toBe(`${KEY}\n`)
    expect(run.stdout).toContain('SSH 服务（sshd）没有在运行')
    expect(run.stdout).not.toContain('已完成')
  }, TIMEOUT)

  it('由 systemd 管理的电脑上服务在运行（名字是 sshd.service）：说“已完成”，不误报', () => {
    const home = path.join(sandbox, 'systemd-running')
    mkdirSync(home, { recursive: true })
    const run = runLinux(sandbox, home, { systemd: 'running' })
    expect(run.code, run.stderr).toBe(0)
    expect(readFileSync(run.file, 'utf8')).toBe(`${KEY}\n`)
    expect(run.stdout).toContain('已完成')
    expect(run.stdout).not.toContain('没有在运行')
  }, TIMEOUT)
})
