import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  SshCommandExplainer, SshFailureNotice, SshServerHelp, SshSetupSteps, SshTroubleshootingList, SshTrustNotice,
} from './AcpSshSetupSteps'
import { authorizeCommand, fingerprintCommand, windowsSshServerCommand } from './sshKeyGuide'
import type { AcpHostInput, AcpHostOs } from './acpWorkspace'

const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleExampleExampleExampleExampleExampleExmp smbot-7-lab'
const host: AcpHostInput = { id: 'dev', kind: 'ssh', os: 'windows', name: 'Windows 开发机', target: 'dev@192.168.1.10' }
const titles = ['公钥没有写到有效的位置', 'SSH 服务没有启动，或者网络不通', '目标电脑的主机指纹变了', '平台一侧的问题']
const noop = () => {}

/** 静态渲染一个元素：调用处写 createElement(具体组件, 属性)，属性类型由组件自己推断。 */
function render(element: ReactElement) {
  return renderToStaticMarkup(element)
}

/** 取出页面上每段命令代码块和公钥文本框里的原文：这里展示什么，用户就复制执行什么。 */
function commandBoxes(html: string): string[] {
  return [...html.matchAll(/<(pre|textarea)[^>]*>([\s\S]*?)<\/\1>/g)].map(([, , body]) => body!
    // <pre> 开头紧邻标签的一个换行会被浏览器忽略，这里同样不算内容。
    .replace(/^\n/, '')
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&#x27;', "'").replaceAll('&amp;', '&'))
}

function renderSteps(patch: { os: AcpHostOs; publicKey?: string; host?: AcpHostInput } = { os: 'windows' }) {
  return render(createElement(SshSetupSteps, { host: patch.host ?? host, publicKey: patch.publicKey ?? KEY, os: patch.os, onOsChange: noop, onCopy: noop }))
}

describe('SSH 设置的分步指引', () => {
  it('按主机登记的系统分两步说明，页面上展示的就是测试过的那段命令原文', () => {
    const html = renderSteps({ os: 'windows' })
    for (const text of ['第 1 步', '在目标电脑上执行命令', '第 2 步', '回到这里检查连接', '用 dev 账号登录', 'PowerShell', '已执行，检查连接', 'dev@192.168.1.10']) {
      expect(html).toContain(text)
    }
    expect(commandBoxes(html)).toEqual([authorizeCommand('windows', KEY)])
    expect(html).toContain('aria-label="第 1 步要执行的命令"')
    expect(html).toContain('aria-label="目标电脑的操作系统"')
    expect(html).not.toContain('mkdir -p')
    expect(html.indexOf('第 1 步')).toBeLessThan(html.indexOf('第 2 步'))
  })

  it('命令放在高度固定、键盘能聚焦的代码块里，不用会随内容长高的文本框', () => {
    const html = renderSteps({ os: 'windows' })
    expect(html).toMatch(/<pre[^>]*tabindex="0"[^>]*aria-label="第 1 步要执行的命令"/)
    // 带名称的容器角色：读屏软件能报出“第 1 步要执行的命令”，又不把每段命令都登记成页面地标。
    expect(html).toContain('role="group"')
    expect(html).not.toContain('role="region"')
    expect(html).not.toContain('<textarea')
    expect(html.match(/复制命令/g)).toHaveLength(1)
  })

  it('切到 Linux 后换成 Linux 的命令和说法', () => {
    const html = renderSteps({ os: 'linux' })
    expect(commandBoxes(html)).toEqual([authorizeCommand('linux', KEY)])
    expect(html).toContain('打开终端')
    expect(html).toContain('bash 和 zsh')
    expect(html).not.toContain('PowerShell')
  })

  it('选中的系统与主机登记的不一致时，第 2 步提醒先改登记：平台是按登记的系统去检查的', () => {
    const html = renderSteps({ os: 'linux' })
    expect(html).toContain('检查连接按登记的操作系统进行')
    expect(html).toContain('这台主机登记的是 Windows，上面显示的是 Linux 的做法')
    expect(html).toContain('把主机的操作系统改成 Linux')
    const reverse = renderSteps({ os: 'windows', host: { ...host, os: 'linux' } })
    expect(reverse).toContain('这台主机登记的是 Linux，上面显示的是 Windows 的做法')
    expect(reverse).toContain('把主机的操作系统改成 Windows')
    // 一致时不出这条提醒，免得每次都读一遍。
    expect(renderSteps({ os: 'windows' })).not.toContain('检查连接按登记的操作系统进行')
  })

  it('折叠说明默认收起：标题都在，会修改系统设置的命令不直接出现', () => {
    const html = renderSteps({ os: 'windows' })
    for (const title of ['目标电脑还没开启 SSH 服务？', '这条命令会做什么？', '怎么核对主机指纹？', '检查失败？常见原因', '只想复制公钥，自己配置']) {
      expect(html).toContain(title)
    }
    expect(html).not.toContain('Add-WindowsCapability')
    expect(html).not.toContain('ssh-keygen')
    expect(commandBoxes(html)).toHaveLength(1)
  })

  it('登记了端口时第 2 步显示完整的连接目标', () => {
    expect(renderSteps({ os: 'windows', host: { ...host, port: 2222 } })).toContain('dev@192.168.1.10:2222')
  })

  it('公钥格式与预期不同时只给公钥，不拼命令', () => {
    const html = renderSteps({ os: 'windows', publicKey: 'ssh-rsa AAAAB3NzaC1yc2E' })
    expect(commandBoxes(html)).toEqual(['ssh-rsa AAAAB3NzaC1yc2E'])
    expect(html).toContain('服务公钥')
    expect(html).toContain('复制公钥')
    // 说明要跟着一起换：不能还让用户“粘贴下面的命令”，也不能再讲这条命令做了什么。
    expect(html).toContain('平台没能生成可直接执行的命令')
    expect(html).not.toContain('把下面的命令整段粘贴')
    expect(html).not.toContain('已完成')
    expect(html).not.toContain('这条命令会做什么')
    expect(html).not.toContain('whoami')
  })

  it('执行后的提示：以「已完成」为准，出现警告先处理，并说明粘贴时的询问怎么选', () => {
    const html = renderSteps({ os: 'windows' })
    expect(html).toContain('最后一行显示「已完成」')
    expect(html).toContain('先按警告里的提示处理')
    expect(html).toContain('选「粘贴」或「仍然粘贴」')
    expect(renderSteps({ os: 'linux' })).toContain('选「粘贴」或「仍然粘贴」')
  })

  it('打开 PowerShell 的说明覆盖从「命令提示符」进入的情况', () => {
    const html = renderSteps({ os: 'windows' })
    expect(html).toContain('如果打开的是「命令提示符」，先输入 powershell 回车')
  })
})

describe('折叠说明的内容', () => {
  it('开启 SSH 服务（Windows）：写明会修改系统设置，防火墙端口跟随登记的端口', () => {
    const html = render(createElement(SshServerHelp, { os: 'windows', port: 22, onCopy: noop }))
    expect(commandBoxes(html)).toEqual([windowsSshServerCommand(22)])
    expect(html).toContain('修改系统设置')
    expect(html).toContain('终端(管理员)')
    expect(html).not.toContain('登记的端口')
    const custom = render(createElement(SshServerHelp, { os: 'windows', port: 2222, onCopy: noop }))
    expect(commandBoxes(custom)).toEqual([windowsSshServerCommand(2222)])
    expect(custom).toContain('登记的端口是 2222')
    expect(commandBoxes(custom)[0]).toContain("-Name 'OpenSSH-Server-In-TCP-2222'")
  })

  it('开启 SSH 服务（Linux）：按发行版各给一行，不出现 Windows 的命令', () => {
    const html = render(createElement(SshServerHelp, { os: 'linux', port: 22, onCopy: noop }))
    expect(commandBoxes(html)).toEqual([
      'sudo apt install -y openssh-server && sudo systemctl enable --now ssh',
      'sudo yum install -y openssh-server && sudo systemctl enable --now sshd',
    ])
    expect(html).toContain('Ubuntu / Debian')
    expect(html).toContain('CentOS / RHEL / Fedora')
    expect(html).not.toContain('Add-WindowsCapability')
  })

  it('「这条命令会做什么」按系统说明各自改了什么，说法与命令实际做的事一致', () => {
    const windows = render(createElement(SshCommandExplainer, { os: 'windows' }))
    expect(windows.match(/<li>/g)).toHaveLength(4)
    expect(windows).toContain('管理员公钥文件')
    expect(windows).toContain('当前账号不是管理员时，不改动任何文件的权限')
    expect(windows).not.toContain('SELinux')
    expect(windows).toContain('私钥不会离开平台服务器')
    const linux = render(createElement(SshCommandExplainer, { os: 'linux' }))
    expect(linux.match(/<li>/g)).toHaveLength(3)
    expect(linux).not.toContain('管理员公钥文件')
    expect(linux).toContain('700 与 600')
    expect(linux).toContain('SELinux')
    expect(linux).toContain('私钥不会离开平台服务器')
  })
})

describe('指纹核对与检查失败', () => {
  it('首次连接显示指纹，并给出在目标电脑上核对指纹的命令', () => {
    const fingerprint = 'ssh-ed25519 SHA256:ABCDEFGHIJKLMNOPQRSTUVWXYZABCDEFG'
    const html = render(createElement(SshTrustNotice, { os: 'windows', fingerprint, onCopy: noop }))
    expect(html).toContain('首次连接需要确认主机指纹')
    expect(html).toContain(fingerprint)
    expect(commandBoxes(html)).toEqual([fingerprintCommand('windows')])
    expect(html).toContain('aria-label="查看主机指纹的命令"')
    const linux = render(createElement(SshTrustNotice, { os: 'linux', fingerprint, onCopy: noop }))
    expect(linux).toContain('/etc/ssh/ssh_host_ed25519_key.pub')
  })

  it('检查失败时标出与报错对应的原因，其余指回折叠说明', () => {
    const html = render(createElement(SshFailureNotice, {
      host, os: 'windows', message: '密钥登录被拒绝，请将平台公钥加入目标 Windows 账号允许的公钥列表',
    }))
    expect(html).toContain('SSH 设置未完成')
    expect(html).toContain('密钥登录被拒绝')
    expect(html.match(/可能是这个原因/g)).toHaveLength(1)
    expect(html).toContain('公钥没有写到有效的位置')
    expect(html).toContain('管理员身份')
    expect(html).not.toContain('目标电脑的主机指纹变了')
    expect(html).toContain('其他情况见第 2 步里的「检查失败？常见原因」')
  })

  it('最可能的原因是 SSH 服务没开启时，开启方法的入口直接放在原因下面，默认收起', () => {
    const message = '无法取得主机指纹，请检查地址、端口和 SSH 服务'
    // 只认折叠按钮：常见原因的说明文字里本来就会出现「目标电脑还没开启 SSH 服务？」这句话。
    const triggers = (html: string) => [...html.matchAll(/<button[^>]*aria-expanded="false"[^>]*>([\s\S]*?)<\/button>/g)].map(match => match[1])
    const html = render(createElement(SshFailureNotice, { host, os: 'windows', message, onCopy: noop }))
    expect(html.match(/可能是这个原因/g)).toHaveLength(1)
    expect(html).toContain('SSH 服务没有启动，或者网络不通')
    // 报错下面就能找到入口，不用回第 1 步；会修改系统设置的命令仍然要点开才出现。
    expect(triggers(html)).toHaveLength(1)
    expect(triggers(html)[0]).toContain('目标电脑还没开启 SSH 服务？')
    expect(html).not.toContain('Add-WindowsCapability')
    expect(html.indexOf('可能是这个原因')).toBeLessThan(html.indexOf('aria-expanded="false"'))
    // 对不上这一条原因、没有可复制的回调（例如只剩报错的那一步）时都不放，免得乱指路。
    const other = render(createElement(SshFailureNotice, {
      host, os: 'windows', message: '密钥登录被拒绝，请将平台公钥加入目标 Windows 账号允许的公钥列表', onCopy: noop,
    }))
    expect(triggers(other)).toHaveLength(0)
    expect(triggers(render(createElement(SshFailureNotice, { host, os: 'windows', message })))).toHaveLength(0)
    expect(triggers(render(createElement(SshFailureNotice, { os: 'windows', message, onCopy: noop })))).toHaveLength(0)
    expect(triggers(render(createElement(SshFailureNotice, { host, os: 'linux', message, onCopy: noop })))).toHaveLength(1)
  })

  it('报错对不上已知原因时列出全部原因，不乱标', () => {
    const html = render(createElement(SshFailureNotice, { host, os: 'linux', message: '连接失败' }))
    expect(html).not.toContain('可能是这个原因')
    for (const title of titles) expect(html).toContain(title)
    expect(html).not.toContain('其他情况见第 2 步')
  })

  it('没有报错时常见原因折叠区列出全部原因，不带标记', () => {
    const html = render(createElement(SshTroubleshootingList, { host, os: 'windows' }))
    expect(html).not.toContain('可能是这个原因')
    for (const title of titles) expect(html).toContain(title)
    expect(html).toContain('休眠')
  })
})
