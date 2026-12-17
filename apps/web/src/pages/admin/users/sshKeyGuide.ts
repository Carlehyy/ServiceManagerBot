import type { AcpHostInput, AcpHostOs } from './acpWorkspace'

/**
 * SSH 设置对话框的操作指引：把服务公钥变成一段用户能直接粘贴执行的命令，并把后端报错翻译成能照做的排查步骤。
 * 这里只生成文本，不碰浏览器和系统。公钥格式不符合预期时返回 null，对话框退回“只展示公钥”，不猜着拼命令。
 */

/** 与后端 ensureSshIdentity 的校验一致（ssh-keygen -t ed25519）。注释只允许免转义的字符，命令里因此不需要任何转义。 */
const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [A-Za-z0-9 ._@:+/-]+)?$/

const DONE = '已完成：公钥已写入。回到平台，点击「已执行，检查连接」。'
const SSH_SERVER_HINT = '回到平台，展开「目标电脑还没开启 SSH 服务？」，开启后把本命令再执行一次。'
// Windows 默认没有安装 OpenSSH 服务器。“找不到 sshd 这个服务”与“服务装了但没启动”分开说：前一种不是出了故障，照平台的说明装上即可。
const SSHD_NOT_INSTALLED = `公钥已写入，但这台电脑还没有安装 SSH 服务（OpenSSH 服务器）。${SSH_SERVER_HINT}`
const SSHD_NOT_RUNNING = `公钥已写入，但 SSH 服务没有在运行。${SSH_SERVER_HINT}`

/** whoami /groups 里管理员组的 SID 与系统语言无关；写全路径是因为装了 Git 的电脑会把 whoami 换成另一个程序。 */
export const WINDOWS_ADMIN_PROBE = `$isAdmin = [bool](& "$env:SystemRoot\\System32\\whoami.exe" /groups | Select-String 'S-1-5-32-544')`
export const WINDOWS_ELEVATION_PROBE = `$elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`

/**
 * 在目标电脑上以登记的账号执行。Windows 的 OpenSSH 对管理员账号只认系统级的管理员公钥文件，而写这个文件需要管理员权限，
 * 所以命令自己判断账号类型和当前窗口的权限，不要求用户先搞清楚自己属于哪种情况。只往文件末尾追加，不改写已有内容。
 */
export function windowsAuthorizeCommand(publicKey: string): string | null {
  if (!PUBLIC_KEY.test(publicKey)) return null
  return [
    `$key = '${publicKey}'`,
    'Write-Host "当前登录的账号：${env:USERNAME}（应当与平台里登记的账号一致）"',
    WINDOWS_ADMIN_PROBE,
    WINDOWS_ELEVATION_PROBE,
    'if ($isAdmin -and -not $elevated) {',
    "  Write-Warning '这个账号是管理员，但当前窗口没有管理员权限，还没有配置完成。请关闭这个窗口，右键开始按钮，选择「终端(管理员)」或「Windows PowerShell(管理员)」，重新粘贴执行一次。'",
    '} else {',
    '  $problems = 0',
    // 真实的控制台窗口里 .NET 调用出错只会显示一行红字，然后接着往下执行：不接住的话，最后一行仍然会是“已完成”。
    '  try {',
    '    $files = @("$env:USERPROFILE\\.ssh\\authorized_keys")',
    '    if ($isAdmin) { $files += "$env:ProgramData\\ssh\\administrators_authorized_keys" }',
    '    foreach ($file in $files) {',
    '      [IO.Directory]::CreateDirectory((Split-Path $file)) | Out-Null',
    "      $text = if ([IO.File]::Exists($file)) { [IO.File]::ReadAllText($file) } else { '' }",
    '      if (-not $text.Contains($key)) {',
    "        $prefix = if ($text.Length -gt 0 -and -not $text.EndsWith([string][char]10)) { [Environment]::NewLine } else { '' }",
    '        [IO.File]::AppendAllText($file, $prefix + $key + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))',
    '      }',
    '    }',
    '    if ($isAdmin) {',
    `      & "$env:SystemRoot\\System32\\icacls.exe" "$env:ProgramData\\ssh\\administrators_authorized_keys" /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null`,
    "      if ($LASTEXITCODE) { $problems++; Write-Warning '公钥已写入，但设置公钥文件的访问权限没有成功。请把这条提示截图发给管理员。' }",
    '    }',
    '  } catch {',
    '    $problems++',
    '    Write-Warning "没有完成：写入公钥时出错。请把这条提示截图发给管理员。（$($_.Exception.Message)）"',
    '  }',
    // 前面已经报了问题时不再检查服务：这时公钥未必写进去了，先让用户解决已经报出来的那一条。
    '  if ($problems -eq 0) {',
    '    $sshd = Get-Service sshd -ErrorAction SilentlyContinue',
    '    if (-not $sshd) {',
    `      $problems++; Write-Warning '${SSHD_NOT_INSTALLED}'`,
    "    } elseif ($sshd.Status -ne 'Running') {",
    `      $problems++; Write-Warning '${SSHD_NOT_RUNNING}'`,
    '    }',
    '  }',
    // 有警告时不再打印“已完成”：用户往往只看最后一行，不能让他带着警告去点检查连接。
    `  if ($problems -eq 0) { Write-Host '${DONE}' }`,
    '}',
  ].join('\n')
}

/**
 * 在目标电脑上以登记的账号执行，不需要管理员权限。先补文件结尾的换行，再按整行比对，重复执行不会写出重复的行。
 * 整段放在子 shell 里，umask 不会留在用户的终端里；任何一步失败都不显示“已完成”。
 */
export function linuxAuthorizeCommand(publicKey: string): string | null {
  if (!PUBLIC_KEY.test(publicKey)) return null
  return [
    '(',
    'umask 077',
    `key='${publicKey}'`,
    'file=~/.ssh/authorized_keys',
    'ok=1',
    'mkdir -p ~/.ssh || ok=0',
    'touch "$file" || ok=0',
    '[ -n "$(tail -c1 "$file")" ] && echo >> "$file"',
    `grep -qxF -- "$key" "$file" || printf '%s\\n' "$key" >> "$file" || ok=0`,
    'chmod 700 ~/.ssh && chmod 600 "$file" || ok=0',
    'command -v restorecon >/dev/null 2>&1 && restorecon -R ~/.ssh',
    // 服务名在各发行版不同（ssh / sshd，新一些的 Ubuntu 由 ssh.socket 激活），逐个试到第一个在运行的为止。
    // 只有 systemd 确实在管理这台电脑时才下结论，WSL 这类没有 systemd 的环境不误报。
    'systemd=0',
    '[ -d /run/systemd/system ] && systemd=1',
    'running=0',
    'if [ "$systemd" = 1 ]; then',
    '  for unit in ssh.service sshd.service ssh.socket sshd.socket; do',
    '    systemctl is-active --quiet "$unit" 2>/dev/null && running=1 && break',
    '  done',
    'fi',
    'if [ "$ok" = 1 ] && [ "$systemd" = 1 ] && [ "$running" = 0 ]; then',
    "  echo '公钥已写入，但 SSH 服务（sshd）没有在运行。回到平台，展开「目标电脑还没开启 SSH 服务？」。'",
    'elif [ "$ok" = 1 ]; then',
    `  echo '${DONE}'`,
    'else',
    "  echo '没有完成：配置公钥时出错了。请把上面的报错内容发给管理员。'",
    'fi',
    ')',
  ].join('\n')
}

export function authorizeCommand(os: AcpHostOs, publicKey: string): string | null {
  return os === 'windows' ? windowsAuthorizeCommand(publicKey) : linuxAuthorizeCommand(publicKey)
}

/**
 * 微软文档里的安装步骤；已安装时第一行直接通过。需要管理员权限和联网，会修改系统设置，所以只放在折叠说明里由用户主动执行。
 * 任何一步出错就停在那里，不会带着“已开启”的提示走到最后一行。
 */
export function windowsSshServerCommand(port: number): string {
  // 非 22 端口不占用系统自带规则的名字：那条规则放行的是 22。
  const rule = port === 22 ? 'OpenSSH-Server-In-TCP' : `OpenSSH-Server-In-TCP-${port}`
  const displayName = port === 22 ? 'OpenSSH Server (sshd)' : `OpenSSH Server (sshd) port ${port}`
  return [
    '& {',
    "  $ErrorActionPreference = 'Stop'",
    "  Write-Host '正在安装并启动 SSH 服务，可能需要几分钟，请稍候…'",
    '  Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null',
    '  Start-Service sshd',
    '  Set-Service -Name sshd -StartupType Automatic',
    `  if (-not (Get-NetFirewallRule -Name '${rule}' -ErrorAction SilentlyContinue)) { New-NetFirewallRule -Name '${rule}' -DisplayName '${displayName}' -Direction Inbound -Protocol TCP -Action Allow -LocalPort ${port} | Out-Null }`,
    `  Enable-NetFirewallRule -Name '${rule}'`,
    "  Write-Host '下面一行状态为 Running 就说明 SSH 服务已开启。回到平台，把第 1 步的命令再执行一次。'",
    '  Get-Service sshd',
    '}',
  ].join('\n')
}

export const LINUX_SSH_SERVER_COMMANDS = [
  { label: 'Ubuntu / Debian', command: 'sudo apt install -y openssh-server && sudo systemctl enable --now ssh' },
  { label: 'CentOS / RHEL / Fedora', command: 'sudo yum install -y openssh-server && sudo systemctl enable --now sshd' },
]

/** 在目标电脑上查看自己的主机指纹，输出里的 SHA256:… 应与平台显示的一致。 */
export function fingerprintCommand(os: AcpHostOs): string {
  return os === 'windows'
    ? 'ssh-keygen -lf "$env:ProgramData\\ssh\\ssh_host_ed25519_key.pub"'
    : 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub'
}

/** server：这条原因的解决办法就是开启 SSH 服务。检查失败的提示据此把开启方法直接放到原因下面，不用再回第 1 步里找。 */
export interface SshTrouble { title: string; detail: string; related: boolean; server: boolean }

/** 平台记录的指纹与目标电脑现在的指纹不一致。只有重新检查才能拿到新指纹，所以这类失败要回到带「已执行，检查连接」的那一步。 */
export function isFingerprintMismatch(message: string): boolean {
  return /主机指纹(校验失败|已变化)/.test(message)
}

const TROUBLES: Array<{ match: RegExp; title: string; windows: string; linux: string; server: boolean }> = [
  {
    match: /密钥登录被拒绝/,
    title: '公钥没有写到有效的位置',
    server: false,
    windows: '这个账号在目标电脑上是管理员时，第 1 步的命令必须在「管理员身份」的窗口里执行（Windows 只认系统级的管理员公钥文件）。再确认一下：执行命令时登录的账号，就是平台里登记的账号。',
    linux: '确认执行命令时登录的账号就是平台里登记的账号。如果目标电脑改过 sshd 的 AuthorizedKeysFile 位置，需要把公钥加到那个文件里。',
  },
  {
    match: /SSH 连接被目标电脑拒绝/,
    title: 'SSH 服务没有监听登记的端口',
    server: true,
    windows: '目标电脑已经能收到连接，但登记端口上没有 SSH 服务在监听。先展开「目标电脑还没开启 SSH 服务？」确认 sshd 已启动；再核对平台登记的端口、目标电脑 sshd 的监听端口和防火墙放行端口是否一致。',
    linux: '目标电脑已经能收到连接，但登记端口上没有 SSH 服务在监听。先展开「目标电脑还没开启 SSH 服务？」确认 sshd 已启动；再核对平台登记的端口、sshd 的监听端口和防火墙放行端口是否一致。',
  },
  {
    match: /无法解析 SSH 主机地址/,
    title: '平台无法解析登记的主机地址',
    server: false,
    windows: '检查平台里登记的主机名有没有拼写错误。如果填的是电脑名或公司 DNS 名称，还要确认平台服务器能解析这个名称；不确定时可以改填目标电脑当前可达的 IP 地址。',
    linux: '检查平台里登记的主机名有没有拼写错误。如果填的是内部 DNS 名称，还要确认平台服务器能解析这个名称；不确定时可以改填目标电脑当前可达的 IP 地址。',
  },
  {
    match: /无法取得主机指纹|SSH 连接超时|超时|timed out/i,
    title: 'SSH 服务没有启动，或者网络不通',
    server: true,
    windows: '最常见的是目标电脑还没开启 SSH 服务：展开「目标电脑还没开启 SSH 服务？」照着做。其次依次确认：目标电脑开机且没有休眠；IP 和端口与平台登记的一致；防火墙放行了端口；平台所在服务器与目标电脑在同一网络，或已接入内网。',
    linux: '依次确认：目标电脑开机；已安装并启动 SSH 服务（展开「目标电脑还没开启 SSH 服务？」）；IP 和端口与平台登记的一致；防火墙放行了端口；平台所在服务器与目标电脑在同一网络，或已接入内网。',
  },
  {
    match: /SSH 非交互连接失败/,
    title: '远程账号或 Shell 没有正常执行检查命令',
    server: false,
    windows: 'SSH 已进入连接阶段，但平台的无交互检查没有得到预期结果。确认平台登记的账号正确，并检查该账号通过 SSH 登录后的默认 Shell、登录脚本或安全策略有没有阻止 PowerShell 非交互命令。',
    linux: 'SSH 已进入连接阶段，但平台的无交互检查没有得到预期结果。确认平台登记的账号正确，并检查该账号的登录 Shell、登录脚本或安全策略有没有阻止非交互命令。',
  },
  {
    match: /主机指纹(校验失败|已变化)/,
    // 与 isFingerprintMismatch 保持一致：这里决定排查提示的排序，那里决定回到哪一步。
    title: '目标电脑的主机指纹变了',
    server: false,
    windows: '目标电脑重装系统或重装过 SSH 服务后，指纹会变化。如果这符合预期，重新点「已执行，检查连接」，核对新显示的指纹后点「确认指纹并信任」。',
    linux: '目标电脑重装系统或重装过 SSH 服务后，指纹会变化。如果这符合预期，重新点「已执行，检查连接」，核对新显示的指纹后点「确认指纹并信任」。',
  },
  {
    match: /SSH 操作失败|正在执行 SSH 操作/,
    title: '平台一侧的问题',
    server: false,
    windows: '提示「正在执行 SSH 操作」时，等几秒再点一次。其他情况说明平台服务器上的 SSH 工具或配置有问题，请把报错内容发给管理员。',
    linux: '提示「正在执行 SSH 操作」时，等几秒再点一次。其他情况说明平台服务器上的 SSH 工具或配置有问题，请把报错内容发给管理员。',
  },
]

/** 常见原因清单。传入后端报错时，与之对应的一条排到最前并标记为可能原因；只取清单顺序里第一条命中的。 */
export function sshTroubleshooting(os: AcpHostOs, message = ''): SshTrouble[] {
  const hit = TROUBLES.findIndex(trouble => trouble.match.test(message))
  return TROUBLES.map((trouble, index) => ({ title: trouble.title, detail: trouble[os], related: index === hit, server: trouble.server }))
    .sort((a, b) => Number(b.related) - Number(a.related))
}
