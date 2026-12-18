/**
 * 远端目录浏览的纯函数回归测试：平台侧路径规范化、Daemon 响应的严格解析、错误映射。
 * 全部是进程内调用：不连接 Daemon，也不读写真实目录。
 */
import { describe, expect, it } from "vitest"
import { DAEMON_LIST_DIRS_PAGE } from "../src/agent/acp/daemon-protocol.js"
import type { AcpDaemonService } from "../src/agent/acp/daemon-service.js"
import {
  ACP_DIRECTORY_ERROR, AcpDirectoryError, createAcpDirectories, normalizeDirectoryPath, parseDirectoryPage,
} from "../src/agent/acp/directories.js"

type Params = { path: string | null; offset: number }

const ROOT: Params = { path: null, offset: 0 }
const WORK: Params = { path: "C:\\work", offset: 0 }

function failure(run: () => unknown): AcpDirectoryError {
  try {
    run()
  } catch (error) {
    if (error instanceof AcpDirectoryError) return error
    throw error
  }
  throw new Error("预期抛出 AcpDirectoryError，但没有抛出")
}

async function asyncFailure(run: () => Promise<unknown>): Promise<AcpDirectoryError> {
  try {
    await run()
  } catch (error) {
    if (error instanceof AcpDirectoryError) return error
    throw error
  }
  throw new Error("预期抛出 AcpDirectoryError，但没有抛出")
}

/** 只实现 listDirs 的假通道：解析与映射测试不需要真实的 Daemon 服务。 */
function channel(listDirs: (hostId: string, params: Params) => Promise<unknown>): AcpDaemonService {
  return { listDirs } as unknown as AcpDaemonService
}

function subdir(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { path: "C:\\work", home: null, entries: [{ name: "demo-project", path: "C:\\work\\demo-project" }], total: 1, nextOffset: null, ...overrides }
}

describe("平台侧的目录路径校验", () => {
  it("只接受规范化的盘符绝对路径，并统一盘符大小写、去掉尾随反斜杠", () => {
    expect(normalizeDirectoryPath("C:\\")).toBe("C:\\")
    expect(normalizeDirectoryPath("c:\\")).toBe("C:\\")
    expect(normalizeDirectoryPath("C:\\work")).toBe("C:\\work")
    expect(normalizeDirectoryPath("C:\\work\\")).toBe("C:\\work")
    expect(normalizeDirectoryPath("c:\\work\\demo-project\\src")).toBe("C:\\work\\demo-project\\src")
    expect(normalizeDirectoryPath("C:\\中文 目录\\子目录")).toBe("C:\\中文 目录\\子目录")
    expect(normalizeDirectoryPath("d:\\Users\\demo")).toBe("D:\\Users\\demo")
    // 界面上可能粘进正斜杠写法：统一成反斜杠后下发，Daemon 的回显才能与条目路径对上。
    expect(normalizeDirectoryPath("c:/work/")).toBe("C:\\work")
    expect(normalizeDirectoryPath("C:/")).toBe("C:\\")
    expect(normalizeDirectoryPath("D:/Users/demo")).toBe("D:\\Users\\demo")
    // Daemon 的路径判定不限制单段长度（只限全路径 4096），平台保持同一判定，避免多拦合法请求。
    expect(normalizeDirectoryPath(`C:\\work\\${"x".repeat(256)}`)).toBe(`C:\\work\\${"x".repeat(256)}`)
    // 只有真正的保留设备名被拒绝，同前缀的普通名字不受影响。
    expect(normalizeDirectoryPath("C:\\work\\nulled")).toBe("C:\\work\\nulled")
    expect(normalizeDirectoryPath("C:\\work\\com10")).toBe("C:\\work\\com10")
  })

  it("拒绝相对路径、UNC、设备路径、空段、点段与 Windows 保留字符", () => {
    for (const value of [
      "",
      "C:",
      "C:work",
      "\\server\\share",
      "\\\\server\\share\\dir",
      "C:\\work\\..\\x",
      "C:\\work\\.",
      "C:\\\\work",
      "C:/work//x",
      "C:\\work\\\\x",
      "/work",
      "C:\\work\\a:b",
      "C:\\work\\a?b",
      "C:\\work\\a<b",
      "C:\\work\\a\u0001b",
      "C:\\work\\a.",
      "C:\\work\\a ",
      "C:\\work\\.. ",
      "C:\\work\\nul",
      "C:\\work\\NUL.txt",
      "C:\\work\\con",
      "C:\\work\\prn",
      "C:\\work\\aux",
      "C:\\work\\COM1",
      "C:\\work\\lpt9",
      `C:\\${"a\\".repeat(3000)}`,
    ]) {
      expect([value, normalizeDirectoryPath(value)]).toEqual([value, null])
    }
  })
})

describe("Daemon 目录页的严格解析", () => {
  it("接受盘符页：home 可用，条目形如 C: / C:\\", () => {
    const page = parseDirectoryPage({
      path: null,
      home: "C:\\Users\\demo",
      entries: [{ name: "C:", path: "C:\\" }, { name: "d:", path: "d:\\" }],
      total: 2,
      nextOffset: null,
    }, ROOT)
    expect(page).toEqual({
      path: null,
      home: "C:\\Users\\demo",
      entries: [{ name: "C:", path: "C:\\" }, { name: "D:", path: "D:\\" }],
      total: 2,
      nextOffset: null,
    })
    expect(parseDirectoryPage({ path: null, home: null, entries: [], total: 0, nextOffset: null }, ROOT)).toEqual({
      path: null, home: null, entries: [], total: 0, nextOffset: null,
    })
  })

  it("接受目录页：路径与请求一致，条目路径必须由请求路径与名称拼出", () => {
    expect(parseDirectoryPage({
      path: "c:\\work",
      home: null,
      entries: [{ name: "demo-project", path: "c:\\work\\demo-project" }, { name: "中文 文件夹", path: "C:\\work\\中文 文件夹" }],
      total: 250,
      nextOffset: 2,
    }, WORK)).toEqual({
      path: "C:\\work",
      home: null,
      entries: [{ name: "demo-project", path: "C:\\work\\demo-project" }, { name: "中文 文件夹", path: "C:\\work\\中文 文件夹" }],
      total: 250,
      nextOffset: 2,
    })
    // 满页时 nextOffset 恰好是「offset + 本页条数」。
    const fullPage = Array.from({ length: DAEMON_LIST_DIRS_PAGE }, (_, index) => ({ name: `d${index}`, path: `C:\\work\\d${index}` }))
    expect(parseDirectoryPage({ path: "C:\\work", home: null, entries: fullPage, total: 250, nextOffset: DAEMON_LIST_DIRS_PAGE }, WORK).nextOffset)
      .toBe(DAEMON_LIST_DIRS_PAGE)
    // 末页允许 nextOffset 为 null，也允许空页。
    expect(parseDirectoryPage({ path: "C:\\work", home: null, entries: [], total: 250, nextOffset: null }, { path: "C:\\work", offset: 200 }).nextOffset).toBeNull()
  })

  it("盘符根本身作为目录时，条目路径是 C:\\Name 而不是 C:\\\\Name", () => {
    const request: Params = { path: "C:\\", offset: 0 }
    expect(parseDirectoryPage({
      path: "C:\\",
      home: null,
      entries: [{ name: "Users", path: "C:\\Users" }, { name: "work", path: "C:\\work" }],
      total: 2,
      nextOffset: null,
    }, request)).toEqual({
      path: "C:\\",
      home: null,
      entries: [{ name: "Users", path: "C:\\Users" }, { name: "work", path: "C:\\work" }],
      total: 2,
      nextOffset: null,
    })
    // 多一个分隔符（C:\\Name）、指向别的目录或相对路径，都不是「父路径 + 分隔符 + name」。
    for (const bad of ["C:\\\\Users", "C:\\Other", "D:\\Users", "Users"]) {
      const error = failure(() => parseDirectoryPage({
        path: "C:\\", home: null, entries: [{ name: "Users", path: bad }], total: 1, nextOffset: null,
      }, request))
      expect([bad, error.status, error.code]).toEqual([bad, 502, "daemon_failed"])
    }
  })

  it("目录页的任何一项不符合协议都按读取失败处理", () => {
    const cases: [string, unknown][] = [
      ["整体不是对象", []],
      ["整体是 null", null],
      ["缺少 path", { home: null, entries: [], total: 0, nextOffset: null }],
      ["path 为 null 但请求的是目录", subdir({ path: null })],
      ["path 与请求不一致", subdir({ path: "C:\\other" })],
      ["path 不是规范化路径", subdir({ path: "C:\\work\\." })],
      ["目录页却带 home", subdir({ home: "C:\\Users\\demo" })],
      ["缺少 home", { path: "C:\\work", entries: [], total: 0, nextOffset: null }],
      ["home 不是路径", subdir({ home: 7 })],
      ["entries 不是数组", subdir({ entries: "nope" })],
      ["条目超过单页上限", subdir({
        entries: Array.from({ length: DAEMON_LIST_DIRS_PAGE + 1 }, (_, index) => ({ name: `d${index}`, path: `C:\\work\\d${index}` })),
        total: DAEMON_LIST_DIRS_PAGE + 1,
      })],
      ["条目不是对象", subdir({ entries: ["x"] })],
      ["条目名为空", subdir({ entries: [{ name: "", path: "C:\\work\\" }] })],
      ["条目名含路径分隔符", subdir({ entries: [{ name: "a/b", path: "C:\\work\\a/b" }] })],
      ["条目名含冒号", subdir({ entries: [{ name: "a:b", path: "C:\\work\\a:b" }] })],
      ["条目名为点段", subdir({ entries: [{ name: "..", path: "C:\\work\\.." }] })],
      ["条目名含控制字符", subdir({ entries: [{ name: "a\u0001b", path: "C:\\work\\a\u0001b" }] })],
      ["条目名是保留设备名", subdir({ entries: [{ name: "NUL", path: "C:\\work\\NUL" }] })],
      ["条目名是带扩展名的保留设备名", subdir({ entries: [{ name: "nul.txt", path: "C:\\work\\nul.txt" }] })],
      ["条目名以点或空格结尾", subdir({ entries: [{ name: "a. ", path: "C:\\work\\a. " }] })],
      ["条目名超长", subdir({ entries: [{ name: "x".repeat(256), path: `C:\\work\\${"x".repeat(256)}` }] })],
      ["条目路径不是请求目录的子路径", subdir({ entries: [{ name: "demo-project", path: "C:\\work\\other" }] })],
      ["条目路径含上级引用", subdir({ entries: [{ name: "demo-project", path: "C:\\work\\demo-project\\..\\x" }] })],
      ["条目路径是相对路径", subdir({ entries: [{ name: "demo-project", path: "demo-project" }] })],
      ["total 为负", subdir({ total: -1 })],
      ["total 不是整数", subdir({ total: 1.5 })],
      ["total 小于本页条数", subdir({ total: 0 })],
      ["nextOffset 等于 offset", subdir({ nextOffset: 0 })],
      ["nextOffset 超过 total", subdir({ nextOffset: 2 })],
      ["nextOffset 不等于 offset 加本页条数", subdir({ total: 250, nextOffset: 150 })],
      ["空页却给了 nextOffset", subdir({ entries: [], total: 250, nextOffset: 0 })],
      ["nextOffset 不是整数", subdir({ nextOffset: 0.5 })],
      ["nextOffset 不是数字", subdir({ nextOffset: "200" })],
      ["缺少 nextOffset", { path: "C:\\work", home: null, entries: [], total: 0 }],
    ]
    for (const [name, value] of cases) {
      const error = failure(() => parseDirectoryPage(value, WORK))
      expect([name, error.status, error.code]).toEqual([name, 502, "daemon_failed"])
    }
  })

  it("盘符页的任何一项不符合协议都按读取失败处理", () => {
    const cases: [string, unknown][] = [
      ["盘符页返回了目录路径", { path: "C:\\", home: null, entries: [], total: 0, nextOffset: null }],
      ["盘符页缺少 home", { path: null, entries: [], total: 0, nextOffset: null }],
      ["home 不是规范化路径", { path: null, home: "Users\\demo", entries: [], total: 0, nextOffset: null }],
      ["盘符名不是盘符", { path: null, home: null, entries: [{ name: "CC:", path: "CC:\\" }], total: 1, nextOffset: null }],
      ["盘符条目路径与名称不一致", { path: null, home: null, entries: [{ name: "C:", path: "C:\\work" }], total: 1, nextOffset: null }],
      ["盘符条目路径是 UNC", { path: null, home: null, entries: [{ name: "C:", path: "\\\\server\\share" }], total: 1, nextOffset: null }],
    ]
    for (const [name, value] of cases) {
      const error = failure(() => parseDirectoryPage(value, ROOT))
      expect([name, error.status, error.code]).toEqual([name, 502, "daemon_failed"])
    }
  })
})

describe("Daemon 错误到平台固定码的映射", () => {
  it("每种 Daemon 错误都有固定的状态码与机器码", async () => {
    const cases: [string, number, string][] = [
      ["daemon_invalid_path", 400, "directory_invalid"],
      ["daemon_not_found", 404, "directory_not_found"],
      ["daemon_access_denied", 403, "directory_denied"],
      ["daemon_too_large", 400, "directory_too_large"],
      ["daemon_not_supported", 409, "daemon_upgrade_required"],
      ["daemon_busy", 429, "daemon_busy"],
      ["daemon_host_busy", 429, "daemon_busy"],
      ["daemon_timeout", 502, "daemon_timeout"],
      ["daemon_failed", 502, "daemon_failed"],
      ["daemon_offline", 409, "daemon_host_offline"],
      ["daemon_host_offline", 409, "daemon_host_offline"],
      ["daemon_task_not_allowed", 502, "daemon_failed"],
      ["something_else", 502, "daemon_failed"],
    ]
    for (const [daemonCode, status, code] of cases) {
      const error = await asyncFailure(() => createAcpDirectories(channel(async () => {
        throw Object.assign(new Error("sensitive-daemon-message"), { code: daemonCode })
      })).list("pc-a", ROOT))
      expect([daemonCode, error.status, error.code]).toEqual([daemonCode, status, code])
      // Daemon 的原始文本绝不进平台文案。
      expect(error.message).not.toContain("sensitive")
      expect(error.message).not.toContain("daemon_")
    }
  })

  it("没有错误码的异常、畸形响应都归到 daemon_failed", async () => {
    const thrown = await asyncFailure(() => createAcpDirectories(channel(async () => {
      throw new Error("sensitive-daemon-message")
    })).list("pc-a", ROOT))
    expect([thrown.status, thrown.code]).toEqual([502, "daemon_failed"])
    expect(thrown.message).not.toContain("sensitive")

    const malformed = await asyncFailure(() => createAcpDirectories(channel(async () => ({
      path: "C:\\work", home: null, entries: [{ name: "a", path: "C:\\evil" }], total: 1, nextOffset: null, extra: "sensitive-daemon-message",
    }))).list("pc-a", WORK))
    expect([malformed.status, malformed.code]).toEqual([502, "daemon_failed"])
    expect(malformed.message).not.toContain("sensitive")
  })

  it("把主机与参数原样交给 Daemon 通道，并返回校验后的页", async () => {
    const calls: Array<{ hostId: string; params: Params }> = []
    const directories = createAcpDirectories(channel(async (hostId, params) => {
      calls.push({ hostId, params })
      return { path: "C:\\work", home: null, entries: [{ name: "demo-project", path: "C:\\work\\demo-project" }], total: 1, nextOffset: null }
    }))
    const page = await directories.list("pc-a", { path: "C:\\work", offset: 200 })
    expect(calls).toEqual([{ hostId: "pc-a", params: { path: "C:\\work", offset: 200 } }])
    expect(page).toMatchObject({ path: "C:\\work", total: 1, nextOffset: null })
    expect(ACP_DIRECTORY_ERROR.FAILED).toBe("daemon_failed")
  })
})
