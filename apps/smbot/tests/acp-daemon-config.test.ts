/**
 * Daemon 接入监听的部署参数解析：纯函数，不启动监听、不读写文件。
 */
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
  DAEMON_DEFAULT_PORT,
  isLoopbackHost,
  resolveDaemonDownloadOrigin,
  resolveDaemonListen,
  type DaemonListen,
} from "../src/config/daemon.js"

const BASE = "C:\\srv\\smbot"
const PORTS = { callback: 4181, admin: 4182, ui: 3111 }

function listen(overrides: Partial<DaemonListen> = {}): DaemonListen {
  return {
    host: "127.0.0.1",
    port: 443,
    publicUrl: "ws://127.0.0.1:443",
    secure: false,
    releaseDir: path.join(BASE, "apps", "smbot-daemon", "release"),
    ...overrides,
  }
}

function listenError(env: NodeJS.Dict<string>, ports = PORTS): Error {
  try {
    resolveDaemonListen(env, BASE, ports)
  } catch (error) {
    return error as Error
  }
  throw new Error("应当拒绝该配置")
}

describe("resolveDaemonListen", () => {
  it("未配置监听地址时返回 null（含空串与纯空白）", () => {
    expect(resolveDaemonListen({}, BASE)).toBeNull()
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "" }, BASE)).toBeNull()
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "   " }, BASE)).toBeNull()
  })

  it("拒绝未指定地址 0.0.0.0 / :: / *", () => {
    for (const host of ["0.0.0.0", "::", "*", "[::]", " 0.0.0.0 "]) {
      expect(listenError({ SMBOT_DAEMON_LISTEN_HOST: host }).message).toContain("不能是 0.0.0.0 或 ::")
    }
  })

  it("拒绝含空白、分隔符、用户信息或超长的主机名", () => {
    for (const host of ["a b", "a/b", "a\\b", "a@b", "a#b", "a?b", "a".repeat(254)]) {
      expect(listenError({ SMBOT_DAEMON_LISTEN_HOST: host }).message).toContain("SMBOT_DAEMON_LISTEN_HOST 无效")
    }
    // 主机名会进接入证书的主题与 SAN：只认字母、数字与 . - _ :，其余字符（含会拆散主题名的 , = +）一律拒绝。
    for (const host of ["a,b", "a=b", "a+b", "a!b", "a~b", "a%b", "a{b}", "a*b", "a\tb", "a\nb", "a,b\x00"]) {
      expect(listenError({ SMBOT_DAEMON_LISTEN_HOST: host }).message, JSON.stringify(host)).toContain("SMBOT_DAEMON_LISTEN_HOST 无效")
      expect(listenError({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_PUBLIC_HOST: host }).message, JSON.stringify(host))
        .toContain("SMBOT_DAEMON_PUBLIC_HOST 无效")
    }
  })

  it("端口缺省 443；非法值回落 443；与回调/管理/后台端口冲突时报错", () => {
    const defaults = resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1" }, BASE, PORTS)
    expect(defaults?.port).toBe(DAEMON_DEFAULT_PORT)
    expect(DAEMON_DEFAULT_PORT).toBe(443)

    const custom = resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_PORT: " 8443 " }, BASE, PORTS)
    expect(custom?.port).toBe(8443)
    expect(custom?.publicUrl).toBe("ws://127.0.0.1:8443")

    for (const raw of ["0", "-1", "65536", "abc", "1.5", ""]) {
      expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_PORT: raw }, BASE, PORTS)?.port).toBe(443)
    }
    for (const port of [PORTS.callback, PORTS.admin, PORTS.ui]) {
      expect(listenError({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_PORT: String(port) }).message)
        .toContain("与回调/管理/后台端口冲突")
    }
    // 不传端口表时不做冲突校验。
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_PORT: "4181" }, BASE)?.port).toBe(4181)
  })

  it("回环地址默认明文 ws://，SMBOT_DAEMON_TLS=1 才走 wss://", () => {
    const loopback = resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1" }, BASE, PORTS)
    expect(loopback).toMatchObject({ host: "127.0.0.1", secure: false, publicUrl: "ws://127.0.0.1:443" })
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "LOCALHOST" }, BASE, PORTS))
      .toMatchObject({ host: "localhost", secure: false, publicUrl: "ws://localhost:443" })
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "[::1]" }, BASE, PORTS))
      .toMatchObject({ host: "::1", secure: false, publicUrl: "ws://[::1]:443" })

    for (const tls of ["1", "true"]) {
      // 回环 TLS：公开主机写计算机名或 IP 都可以，Daemon 认平台靠证书指纹，不看证书里的名字。
      expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_TLS: tls, SMBOT_DAEMON_PUBLIC_HOST: "localhost" }, BASE, PORTS))
        .toMatchObject({ secure: true, publicUrl: "wss://localhost:443" })
      expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_TLS: tls }, BASE, PORTS))
        .toMatchObject({ secure: true, publicUrl: "wss://127.0.0.1:443" })
    }
    for (const tls of ["0", "false", "yes", "TRUE"]) {
      expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_TLS: tls }, BASE, PORTS)?.secure).toBe(false)
    }
  })

  it("非回环地址恒走 TLS，公开主机可以是计算机名或 IP（IPv6 加方括号）", () => {
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "desktop-abc.corp.example" }, BASE, PORTS)).toMatchObject({
      host: "desktop-abc.corp.example", secure: true, publicUrl: "wss://desktop-abc.corp.example:443",
    })
    // 目标机未必能解析平台的计算机名：生产环境直接用平台 IP（例如 http://10.0.0.5:3111 对应的 10.0.0.5）。
    for (const host of ["10.0.0.5", "192.168.1.20", "2001:db8::5"]) {
      expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: host }, BASE, PORTS)).toMatchObject({
        host, secure: true, publicUrl: `wss://${host.includes(":") ? `[${host}]` : host}:443`,
      })
    }
    // 绑定 IP 但公开主机名是计算机名：允许。
    expect(resolveDaemonListen({
      SMBOT_DAEMON_LISTEN_HOST: "10.0.0.5",
      SMBOT_DAEMON_PUBLIC_HOST: "desktop-abc.corp.example",
    }, BASE, PORTS)).toMatchObject({
      host: "10.0.0.5", secure: true, publicUrl: "wss://desktop-abc.corp.example:443",
    })
    // 绑定一个网卡、对外公布另一个地址：允许。
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "192.168.1.20", SMBOT_DAEMON_PUBLIC_HOST: "192.168.1.21" }, BASE, PORTS))
      .toMatchObject({ host: "192.168.1.20", publicUrl: "wss://192.168.1.21:443" })
  })

  it("公开主机名可覆盖，按需加方括号；带引号或 shell 符号的主机名一律拒绝", () => {
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_PUBLIC_HOST: "10.0.0.5" }, BASE, PORTS))
      .toMatchObject({ secure: false, publicUrl: "ws://10.0.0.5:443" })
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_PUBLIC_HOST: "[2001:db8::5]" }, BASE, PORTS))
      .toMatchObject({ secure: false, publicUrl: "ws://[2001:db8::5]:443" })
    // TLS + 回环监听时公开主机同样可以是 IP 或计算机名。
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_TLS: "1", SMBOT_DAEMON_PUBLIC_HOST: "10.0.0.5" }, BASE, PORTS))
      .toMatchObject({ secure: true, publicUrl: "wss://10.0.0.5:443" })
    expect(resolveDaemonListen({
      SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_TLS: "1", SMBOT_DAEMON_PUBLIC_HOST: "desktop-abc.corp.example",
    }, BASE, PORTS)).toMatchObject({ secure: true, publicUrl: "wss://desktop-abc.corp.example:443" })

    // 主机会原样写进安装命令的 PowerShell 单引号字符串：引号与 shell 符号必须拒绝。
    for (const host of ["a b", "a/b", "a@b", "a".repeat(254), "a'b", 'a"b', "a;b", "a$b", "a`b", "a|b", "a&b"]) {
      expect(listenError({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_PUBLIC_HOST: host }).message, host)
        .toContain("SMBOT_DAEMON_PUBLIC_HOST 无效")
    }
    for (const host of ["a'b", 'a"b', "a;b", "a$b"]) {
      expect(listenError({ SMBOT_DAEMON_LISTEN_HOST: host }).message, host).toContain("SMBOT_DAEMON_LISTEN_HOST 无效")
    }
  })

  it("安装包目录缺省在 <baseDir>/apps/smbot-daemon/release，可覆盖", () => {
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1" }, BASE, PORTS)?.releaseDir)
      .toBe(path.join(BASE, "apps", "smbot-daemon", "release"))
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_RELEASE_DIR: "  " }, BASE, PORTS)?.releaseDir)
      .toBe(path.join(BASE, "apps", "smbot-daemon", "release"))
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_RELEASE_DIR: "D:\\packs" }, BASE, PORTS)?.releaseDir)
      .toBe("D:\\packs")
    expect(resolveDaemonListen({ SMBOT_DAEMON_LISTEN_HOST: "127.0.0.1", SMBOT_DAEMON_RELEASE_DIR: "packs" }, BASE, PORTS)?.releaseDir)
      .toBe(path.resolve("packs"))
  })

  it("isLoopbackHost 识别带方括号、大小写与首尾空白", () => {
    for (const host of ["127.0.0.1", "LOCALHOST", "::1", "[::1]", " 127.0.0.1 "]) expect(isLoopbackHost(host)).toBe(true)
    for (const host of ["0.0.0.0", "10.0.0.1", "desktop-abc", "localhost."]) expect(isLoopbackHost(host)).toBe(false)
  })
})

describe("resolveDaemonDownloadOrigin", () => {
  it("缺省使用后台端口与绑定地址", () => {
    expect(resolveDaemonDownloadOrigin({}, { host: "127.0.0.1", ui: 3111 }, listen())).toBe("http://127.0.0.1:3111")
    expect(resolveDaemonDownloadOrigin({}, { host: "::1", ui: 3111 }, listen())).toBe("http://[::1]:3111")
  })

  it("后台绑定 0.0.0.0 / :: 时取 Daemon 公开主机名", () => {
    for (const host of ["0.0.0.0", "::", "*"]) {
      expect(resolveDaemonDownloadOrigin({}, { host, ui: 3111 }, listen({ publicUrl: "wss://desktop-abc.corp.example:443" })))
        .toBe("http://desktop-abc.corp.example:3111")
    }
    expect(resolveDaemonDownloadOrigin({}, { host: "0.0.0.0", ui: 3111 }, listen({ publicUrl: "ws://[::1]:443" })))
      .toBe("http://[::1]:3111")
  })

  it("SMBOT_DAEMON_DOWNLOAD_ORIGIN 覆盖值必须是仅含协议、主机与端口的 http(s) 地址", () => {
    expect(resolveDaemonDownloadOrigin(
      { SMBOT_DAEMON_DOWNLOAD_ORIGIN: " https://pc.example:8443 " },
      { host: "127.0.0.1", ui: 3111 }, listen(),
    )).toBe("https://pc.example:8443")
    expect(resolveDaemonDownloadOrigin(
      { SMBOT_DAEMON_DOWNLOAD_ORIGIN: "https://pc.example:443" },
      { host: "127.0.0.1", ui: 3111 }, listen(),
    )).toBe("https://pc.example")

    for (const value of [
      "ftp://pc.example:3111", "pc:3111", "not a url", "http://",
      "http://user@pc.example:3111", "http://pc.example:3111/path",
      "http://pc.example:3111?x=1", "http://pc.example:3111#hash",
    ]) {
      let error: Error | null = null
      try {
        resolveDaemonDownloadOrigin({ SMBOT_DAEMON_DOWNLOAD_ORIGIN: value }, { host: "127.0.0.1", ui: 3111 }, listen())
      } catch (caught) {
        error = caught as Error
      }
      expect(error?.message).toContain("SMBOT_DAEMON_DOWNLOAD_ORIGIN 无效")
    }
  })
})
