import { describe, expect, it } from 'vitest'
import {
  LINUX_SSH_SERVER_COMMANDS, WINDOWS_ADMIN_PROBE, WINDOWS_ELEVATION_PROBE, authorizeCommand, fingerprintCommand,
  linuxAuthorizeCommand, sshTroubleshooting, windowsAuthorizeCommand, windowsSshServerCommand,
} from './sshKeyGuide'

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExampleExmp smbot-7-lab'

describe('公钥授权命令', () => {
  it('Windows 命令自带账号类型与窗口权限判断，并覆盖管理员与普通账号两个位置', () => {
    const command = windowsAuthorizeCommand(KEY)!
    const lines = command.split('\n')
    expect(lines[0]).toBe(`$key = '${KEY}'`)
    expect(lines[1]).toBe('Write-Host "当前登录的账号：${env:USERNAME}（应当与平台里登记的账号一致）"')
    expect(command).toContain(WINDOWS_ADMIN_PROBE)
    expect(command).toContain(WINDOWS_ELEVATION_PROBE)
    expect(command).toContain('"$env:USERPROFILE\\.ssh\\authorized_keys"')
    expect(command).toContain('"$env:ProgramData\\ssh\\administrators_authorized_keys"')
    expect(command).toContain('& "$env:SystemRoot\\System32\\icacls.exe" "$env:ProgramData\\ssh\\administrators_authorized_keys" /inheritance:r /grant \'*S-1-5-32-544:F\' /grant \'*S-1-5-18:F\'')
    expect(command).toContain('if ($isAdmin -and -not $elevated) {')
    expect(command).toContain('管理员权限')
    expect(lines.filter(line => line.includes(KEY))).toHaveLength(1)
  })

  it('Windows 命令只追加不覆写；写入与改权限都接住异常，“已完成”只在零问题时打印', () => {
    const command = windowsAuthorizeCommand(KEY)!
    expect(command).toContain('[IO.File]::AppendAllText(')
    expect(command).toContain("[Text.UTF8Encoding]::new($false)")
    expect(command).not.toMatch(/WriteAllLines|WriteAllText|Set-Content|Out-File|Remove-Item/)
    const guarded = command.slice(command.indexOf('  try {'), command.indexOf('  } catch {'))
    expect(guarded).toContain('[IO.File]::AppendAllText(')
    expect(guarded).toContain('icacls.exe')
    expect(command).toContain("  } catch {\n    $problems++\n    Write-Warning \"没有完成：写入公钥时出错。")
    expect(command).toContain("if ($problems -eq 0) { Write-Host '已完成")
    // 前面已经报了问题（例如没写进去）就不再检查服务：那再说“公钥已写入”不符合事实。
    expect(command).toContain("\n  }\n  if ($problems -eq 0) {\n    $sshd = Get-Service sshd -ErrorAction SilentlyContinue")
    // 没装 OpenSSH 服务器（Windows 的默认状态，找不到 sshd 服务）与装了没启动分开说，两种说法都指回平台的开启方法。
    expect(command).toContain("    if (-not $sshd) {\n      $problems++; Write-Warning '公钥已写入，但这台电脑还没有安装 SSH 服务（OpenSSH 服务器）。回到平台，展开「目标电脑还没开启 SSH 服务？」")
    expect(command).toContain("    } elseif ($sshd.Status -ne 'Running') {\n      $problems++; Write-Warning '公钥已写入，但 SSH 服务没有在运行。回到平台，展开「目标电脑还没开启 SSH 服务？」")
    // 每一条警告都伴随问题计数加一：带警告时不可能再打印“已完成”。例外是“窗口没有管理员权限”，到那一步脚本就结束了。
    const lines = command.split('\n')
    const warnings = lines.flatMap((line, index) => line.includes('Write-Warning ') ? [line + lines[index - 1]] : [])
    expect(warnings).toHaveLength(5)
    expect(warnings[0]).toContain('管理员权限')
    expect(warnings.slice(1).every(text => /\$problems\+\+/.test(text))).toBe(true)
  })

  it('Windows 命令只碰当前账号的 .ssh 和系统的管理员公钥文件：没有盘符路径，环境变量只用这几个', () => {
    const command = windowsAuthorizeCommand(KEY)!
    expect(command).not.toMatch(/[A-Za-z]:\\/)
    expect(command).not.toMatch(/GetFolderPath|\$HOME\b|Remove-Item|Set-Acl|takeown|net (user|localgroup)/)
    const names = [...command.matchAll(/\$\{?env:([A-Za-z_]+)/g)].map(match => match[1])
    expect([...new Set(names)].sort()).toEqual(['ProgramData', 'SystemRoot', 'USERNAME', 'USERPROFILE'])
  })

  it('Linux 命令在子 shell 里收紧权限，按整行比对后追加，任何一步失败都不说“已完成”', () => {
    const command = linuxAuthorizeCommand(KEY)!
    const lines = command.split('\n')
    expect(lines[0]).toBe('(')
    expect(lines.at(-1)).toBe(')')
    expect(lines[1]).toBe('umask 077')
    expect(lines[2]).toBe(`key='${KEY}'`)
    expect(command).toContain('ok=1')
    expect(command).toContain('mkdir -p ~/.ssh || ok=0')
    expect(command).toContain('[ -n "$(tail -c1 "$file")" ] && echo >> "$file"')
    expect(command).toContain(`grep -qxF -- "$key" "$file" || printf '%s\\n' "$key" >> "$file" || ok=0`)
    expect(command).toContain('chmod 700 ~/.ssh && chmod 600 "$file" || ok=0')
    expect(command).toContain('restorecon -R ~/.ssh')
    // 服务名各发行版不同（ssh / sshd，新一些的 Ubuntu 由 ssh.socket 激活），逐个试；
    // 只有 systemd 确实在管理这台电脑时才下结论，WSL 这类环境不误报。
    expect(command).toContain('[ -d /run/systemd/system ] && systemd=1')
    expect(command).toContain('for unit in ssh.service sshd.service ssh.socket sshd.socket; do')
    expect(command).toContain('if [ "$ok" = 1 ] && [ "$systemd" = 1 ] && [ "$running" = 0 ]; then')
    expect(command).toContain('elif [ "$ok" = 1 ]; then')
    expect(command).toContain('没有完成')
    expect(command).not.toMatch(/\bsudo\b|\brm\b/)
    expect(lines.filter(line => line.includes(KEY))).toHaveLength(1)
  })

  it('Linux 命令的输出只写到 authorized_keys，不碰系统目录，也不需要管理员权限', () => {
    const command = linuxAuthorizeCommand(KEY)!
    expect(command).not.toMatch(/\/etc\/|\/root\/|\$HOME|\bsudo\b|\brm\b/)
    expect([...command.matchAll(/>>? *("[^"]*"|[^\s;|&)]+)/g)].map(match => match[1])).toEqual([
      '"$file"', '"$file"', '/dev/null', '/dev/null',
    ])
  })

  it('公钥格式不符合预期时不拼命令，避免引号、换行或不可见字符混进要执行的文本', () => {
    const head = KEY.split(' ')[1]!
    for (const bad of [
      '', 'ssh-rsa ' + head, KEY + '\n', KEY + '\u2028', KEY + '\r', 'ssh-ed25519 ' + head + " a'b",
      'ssh-ed25519 ' + head + ' a"b', 'ssh-ed25519 ' + head + ' a\\b', 'ssh-ed25519 ' + head + ' a$(whoami)',
      'ssh-ed25519 ' + head + ' a`b', 'ssh-ed25519 ' + head + ' a\tb', "ssh-ed25519 'quoted'",
      'ssh-ed25519 ' + head + '\u0000',
      // 长得和普通字符差不多的：弯引号、零宽空格、不间断空格、全角空格。
      'ssh-ed25519 ' + head + ' a\u2019b', 'ssh-ed25519 ' + head + ' a\u200Bb', 'ssh-ed25519 ' + head + '\u00A0comment',
      KEY + '\u3000',
    ]) {
      expect(windowsAuthorizeCommand(bad), JSON.stringify(bad)).toBeNull()
      expect(linuxAuthorizeCommand(bad), JSON.stringify(bad)).toBeNull()
    }
    expect(authorizeCommand('windows', KEY)).toBe(windowsAuthorizeCommand(KEY))
    expect(authorizeCommand('linux', KEY)).toBe(linuxAuthorizeCommand(KEY))
    expect(authorizeCommand('linux', 'ssh-rsa AAAA')).toBeNull()
  })
})

describe('开启 SSH 服务与核对指纹', () => {
  it('Windows 服务命令使用微软文档的能力名称，出错即停，防火墙端口取登记的端口', () => {
    const command = windowsSshServerCommand(22)
    const lines = command.split('\n')
    expect(lines[0]).toBe('& {')
    expect(lines[1]).toBe("  $ErrorActionPreference = 'Stop'")
    expect(lines.at(-1)).toBe('}')
    expect(command).toContain('Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0')
    expect(command).toContain('Start-Service sshd')
    expect(command).toContain("Set-Service -Name sshd -StartupType Automatic")
    expect(command).toContain("-Name 'OpenSSH-Server-In-TCP'")
    expect(command).toContain('-LocalPort 22')
    expect(command).toContain('Running')
  })

  it('非 22 端口用独立的防火墙规则名，不去动系统自带那条放行 22 的规则', () => {
    const command = windowsSshServerCommand(2222)
    expect(command).toContain("-Name 'OpenSSH-Server-In-TCP-2222'")
    expect(command).toContain('-LocalPort 2222')
    expect(command).not.toContain("'OpenSSH-Server-In-TCP'")
  })

  it('Linux 给出两族发行版的安装启动命令，都不含登记的主机或账号', () => {
    expect(LINUX_SSH_SERVER_COMMANDS.map(item => item.command)).toEqual([
      'sudo apt install -y openssh-server && sudo systemctl enable --now ssh',
      'sudo yum install -y openssh-server && sudo systemctl enable --now sshd',
    ])
  })

  it('指纹命令按系统读取目标电脑的 ed25519 主机公钥', () => {
    expect(fingerprintCommand('windows')).toBe('ssh-keygen -lf "$env:ProgramData\\ssh\\ssh_host_ed25519_key.pub"')
    expect(fingerprintCommand('linux')).toBe('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub')
  })
})

describe('检查失败的常见原因', () => {
  it('后端的每类报错都对应到一条原因，并排到最前', () => {
    const cases: Array<[string, string]> = [
      ['密钥登录被拒绝，请将平台公钥加入目标 Windows 账号允许的公钥列表', '公钥没有写到有效的位置'],
      ['无法取得主机指纹，请检查地址、端口和 SSH 服务', 'SSH 服务没有启动，或者网络不通'],
      ['SSH 连接被目标电脑拒绝，请确认 SSH 服务已启动，并检查登记端口和防火墙', 'SSH 服务没有监听登记的端口'],
      ['SSH 连接超时，请确认目标电脑已开机且未休眠，并检查网络、VPN、登记地址和端口', 'SSH 服务没有启动，或者网络不通'],
      ['无法解析 SSH 主机地址，请检查平台登记的主机名或 DNS', '平台无法解析登记的主机地址'],
      ['SSH 非交互连接失败，请核对目标账号、公钥权限和远程 Shell', '远程账号或 Shell 没有正常执行检查命令'],
      ['主机指纹已变化，请重新检测并核对', '目标电脑的主机指纹变了'],
      ['主机指纹校验失败，请重新检测并核对指纹', '目标电脑的主机指纹变了'],
      ['这台主机正在执行 SSH 操作，请稍后重试', '平台一侧的问题'],
      ['SSH 操作失败，请检查 OpenSSH 工具、主机地址、账号公钥和文件权限', '平台一侧的问题'],
    ]
    for (const os of ['windows', 'linux'] as const) {
      for (const [message, title] of cases) {
        const list = sshTroubleshooting(os, message)
        expect(list[0]).toMatchObject({ title, related: true })
        expect(list.filter(item => item.related)).toHaveLength(1)
        expect(list).toHaveLength(7)
        // 只有确实可能通过开启 / 修正 SSH 服务解决的两条原因会直接展示开启服务入口。
        expect(list.filter(item => item.server).map(item => item.title).sort()).toEqual([
          'SSH 服务没有监听登记的端口', 'SSH 服务没有启动，或者网络不通',
        ].sort())
      }
    }
  })

  it('没有报错时保持固定顺序，都不标记为可能原因；Windows 与 Linux 的说明分别给出', () => {
    for (const os of ['windows', 'linux'] as const) {
      const list = sshTroubleshooting(os)
      expect(list.map(item => item.title)).toEqual([
        '公钥没有写到有效的位置', 'SSH 服务没有监听登记的端口', '平台无法解析登记的主机地址',
        'SSH 服务没有启动，或者网络不通', '远程账号或 Shell 没有正常执行检查命令', '目标电脑的主机指纹变了', '平台一侧的问题',
      ])
      expect(list.every(item => !item.related)).toBe(true)
    }
    expect(sshTroubleshooting('windows')[0]!.detail).toContain('管理员身份')
    expect(sshTroubleshooting('linux')[0]!.detail).not.toContain('管理员身份')
    expect(sshTroubleshooting('windows')[3]!.detail).toContain('休眠')
    expect(sshTroubleshooting('linux')[3]!.detail).toContain('已安装并启动 SSH 服务')
  })
})
