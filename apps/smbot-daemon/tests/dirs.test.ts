/**
 * `listDirs`：路径校验、盘符探测、目录过滤与排序、分页、单帧守护与错误映射。
 *
 * 目录用真实临时目录（`fs.mkdtempSync`），只碰系统临时区；盘符探测、用户目录、
 * readdir 与单帧上限都可以注入，用假实现覆盖真实机器上造不出来的场景（无权限、超大目录）。
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  DAEMON_LIST_DIRS_MAX_ENTRIES,
  DAEMON_LIST_DIRS_PAGE,
  DAEMON_RPC_ERROR,
} from "../../smbot/src/agent/acp/daemon-protocol.js"
import { listDirs as list, normalizeDirPath, type ListDirsOptions, type DirEntryLike } from "../src/dirs.js"
import { createMemoryLogger } from "../src/log.js"

// Drive probes and C: paths use Windows fixtures. Real temp paths use the native OS.
function listDirs(params: unknown, options: ListDirsOptions = {}) {
  const dir = (params as { path?: unknown } | null)?.path
  return list(params, { posix: typeof dir === "string" && dir.startsWith("/"), ...options })
}

const roots: string[] = []

/** 每个用例一个独立的临时目录，结束后删干净。 */
function makeRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "smbot-dirs-"))
  roots.push(root)
  return root
}

function makeDirs(root: string, names: readonly string[]): void {
  for (const name of names) mkdirSync(path.join(root, name), { recursive: true })
}

/** 造一个假的目录条目：只需要名称与「是否目录」。 */
function dirent(name: string, directory = true): DirEntryLike {
  return { name, isDirectory: () => directory }
}

function namesOf(result: { entries: { name: string }[] }): string[] {
  return result.entries.map((entry) => entry.name)
}

/** 造一个带 errno 的假失败，模拟真实 `readdir` 的抛错。 */
function fsError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("normalizeDirPath", () => {
  it("接受盘符绝对路径，并统一成反斜杠、去掉尾随反斜杠", () => {
    expect(normalizeDirPath("C:\\")).toBe("C:\\")
    expect(normalizeDirPath("C:\\work")).toBe("C:\\work")
    expect(normalizeDirPath("C:\\work\\")).toBe("C:\\work")
    expect(normalizeDirPath("C:/work/x")).toBe("C:\\work\\x")
    expect(normalizeDirPath("D:\\a b\\中文")).toBe("D:\\a b\\中文")
    // 盘符大小写保持用户给的原样：回显与条目路径用同一种写法。
    expect(normalizeDirPath("c:/work")).toBe("c:\\work")
  })

  it("拒绝相对路径、点段、UNC、设备命名空间与非法字符", () => {
    const invalid = [
      "",
      "relative",
      "\\Windows",
      "/home/x",
      "C:",
      "C:work",
      "C:\\a\\..\\b",
      "C:\\a\\.\\b",
      "C:\\\\a",
      "C:\\a\\\\",
      "\\\\server\\share",
      "\\\\?\\C:\\x",
      "\\\\.\\C:\\x",
      "C:\\a:b",
      "C:\\bad|name",
      "C:\\bad<name",
      "C:\\bad>name",
      "C:\\bad\"name",
      "C:\\bad?name",
      "C:\\bad*name",
      "C:\\bad\u0001name",
      "C:\\bad\u007fname",
    ]
    for (const value of invalid) expect(normalizeDirPath(value), value).toBeNull()
    expect(normalizeDirPath(undefined)).toBeNull()
    expect(normalizeDirPath(null)).toBeNull()
    expect(normalizeDirPath(42)).toBeNull()
    // 长度上限 4096：盘符前缀就占了 3 个字符。
    expect(normalizeDirPath(`C:\\${"a".repeat(4093)}`)).toBe(`C:\\${"a".repeat(4093)}`)
    expect(normalizeDirPath(`C:\\${"a".repeat(4094)}`)).toBeNull()
  })

  it("拒绝解析时会变形的段：末尾的点或空格、Windows 保留设备名", () => {
    // Win32 解析路径会剥掉段末的空格与点：`.. ` 实际等价于 `..`，`a. ` 等价于 `a`，回显的路径会与真实目录对不上。
    const distorted = ["C:\\work\\a\\.. ", "C:\\work\\a\\. ", "C:\\work\\a. ", "C:\\work\\a.", "C:\\work\\a ", "C:\\...", "C:\\work\\a\\b.\\ "]
    for (const value of distorted) expect(normalizeDirPath(value), JSON.stringify(value)).toBeNull()
    // 点和空格在段的中间是合法名称。
    expect(normalizeDirPath("C:\\a.b\\c d\\e .f")).toBe("C:\\a.b\\c d\\e .f")
    // `NUL`、`NUL.txt`、`COM1` 这类段会被解析成设备而不是目录。
    const reserved = ["C:\\work\\NUL", "C:\\work\\nul.txt", "C:\\con", "C:\\work\\Aux", "C:\\work\\COM1.log", "C:\\work\\lpt9", "C:\\PRN"]
    for (const value of reserved) expect(normalizeDirPath(value), value).toBeNull()
    // 只是包含这些字母的名称仍然合法。
    expect(normalizeDirPath("C:\\work\\console\\nulldata\\com10\\auxiliary")).toBe("C:\\work\\console\\nulldata\\com10\\auxiliary")
  })
})

describe("listDirs 列盘符", () => {
  it("探测存在的盘符并按字母排序，home 取当前用户目录", async () => {
    const result = await listDirs({ path: null }, {
      driveExists: async (root) => root === "C:\\" || root === "D:\\",
      homedir: () => "C:\\Users\\tester",
    })
    expect(result).toEqual({
      path: null,
      home: "C:\\Users\\tester",
      entries: [{ name: "C:", path: "C:\\" }, { name: "D:", path: "D:\\" }],
      total: 2,
      nextOffset: null,
    })
  })

  it("一个盘符都探测不到时返回空列表", async () => {
    const result = await listDirs({ path: null }, { driveExists: async () => false, homedir: () => "C:\\Users\\tester" })
    expect(result.entries).toEqual([])
    expect(result.total).toBe(0)
    expect(result.nextOffset).toBeNull()
    expect(result.path).toBeNull()
  })

  it("home 不是规范化的盘符绝对路径时为 null", async () => {
    const result = await listDirs({ path: null }, { driveExists: async () => true, homedir: () => "/home/tester" })
    expect(result.home).toBeNull()
    expect(result.entries).toHaveLength(26)
    expect(result.entries[0]).toEqual({ name: "A:", path: "A:\\" })
    expect(result.entries.at(-1)).toEqual({ name: "Z:", path: "Z:\\" })
  })

  it("列盘符忽略 offset / limit（盘符最多 26 个）", async () => {
    const result = await listDirs({ path: null, offset: 1, limit: 1 }, { driveExists: async (root) => root === "C:\\", homedir: () => "C:\\Users\\tester" })
    expect(namesOf(result)).toEqual(["C:"])
    expect(result.total).toBe(1)
    expect(result.nextOffset).toBeNull()
  })

  it("列盘符同样校验参数：path 缺省与非法分页参数都不放行", async () => {
    await expect(listDirs({}, { driveExists: async () => true })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.INVALID_PATH })
    await expect(listDirs({ path: null, offset: -1 }, { driveExists: async () => true })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.FAILED })
  })

  it("26 个盘符并行探测：任何一个返回之前，其余盘符的探测都已发起", async () => {
    // 串行探测会卡在第一个盘符上：这里要等 26 个探测全部发起后才统一放行。
    const pending: (() => void)[] = []
    const driveExists = (root: string) => new Promise<boolean>((resolve) => {
      pending.push(() => resolve(root === "C:\\" || root === "D:\\"))
      if (pending.length === 26) for (const release of pending) release()
    })
    const result = await listDirs({ path: null }, { driveExists, homedir: () => "C:\\Users\\tester" })
    expect(namesOf(result)).toEqual(["C:", "D:"])
  }, 1_000)

  it("单个盘符的探测超过上限时按不存在处理，不拖住整个列表", async () => {
    // 断开的映射网络盘：探测一直不返回。
    const result = await listDirs({ path: null }, {
      driveExists: (root) => (root === "Z:\\" ? new Promise<boolean>(() => {}) : Promise.resolve(root === "C:\\")),
      probeTimeoutMs: 20,
      homedir: () => "C:\\Users\\tester",
    })
    expect(namesOf(result)).toEqual(["C:"])
    expect(result.total).toBe(1)
  }, 5_000)
})

describe("listDirs 列目录", () => {
  it("列出下一级文件夹：只保留目录，路径是规范化完整路径", async () => {
    const root = makeRoot()
    makeDirs(root, ["alpha", path.join("alpha", "deep"), "beta"])
    writeFileSync(path.join(root, "note.txt"), "x")

    const result = await listDirs({ path: root })
    expect(result.path).toBe(root)
    expect(result.home).toBeNull()
    expect(result.entries).toEqual([
      { name: "alpha", path: path.join(root, "alpha") },
      { name: "beta", path: path.join(root, "beta") },
    ])
    expect(result.total).toBe(2)
    expect(result.nextOffset).toBeNull()
  })

  it("请求路径带尾随分隔符时正常列出，回显不带尾随分隔符", async () => {
    const root = makeRoot()
    makeDirs(root, ["alpha"])
    const result = await listDirs({ path: root + path.sep })
    expect(result.path).toBe(root)
    expect(namesOf(result)).toEqual(["alpha"])
    expect(result.entries[0]?.path).toBe(path.join(root, "alpha"))
  })

  it("空目录与「只有文件没有子目录」都返回空列表", async () => {
    const root = makeRoot()
    const empty = path.join(root, "empty")
    const filesOnly = path.join(root, "files")
    makeDirs(root, ["empty", "files"])
    writeFileSync(path.join(filesOnly, "a.txt"), "x")

    for (const dir of [empty, filesOnly]) {
      const result = await listDirs({ path: dir })
      expect(result.entries).toEqual([])
      expect(result.total).toBe(0)
      expect(result.nextOffset).toBeNull()
    }
  })

  it("按名称不区分大小写升序，只有大小写不同时再按原始字符串排", async () => {
    const entries = ["beta", "Alpha", "alpha", "gamma", "Beta"].map((name) => dirent(name))
    const result = await listDirs({ path: "C:\\work" }, { readdir: async () => entries })
    expect(namesOf(result)).toEqual(["Alpha", "alpha", "Beta", "beta", "gamma"])
  })

  it("$ 开头的目录被跳过（回收站、系统保留目录与安全软件诱饵目录）", async () => {
    const root = makeRoot()
    makeDirs(root, ["$Recycle.Bin", "normal"])
    expect(namesOf(await listDirs({ path: root }))).toEqual(["normal"])
  })

  it("名称不合法的条目被跳过：空、过长、控制字符、分隔符与 Windows 保留字符", async () => {
    const entries = [
      dirent("keep"),
      dirent("b".repeat(255)),
      dirent("c".repeat(256)),
      dirent(""),
      dirent("bad:name"),
      dirent("bad/name"),
      dirent("bad\\name"),
      dirent("bad<name"),
      dirent("bad>name"),
      dirent("bad|name"),
      dirent("bad\"name"),
      dirent("bad?name"),
      dirent("bad*name"),
      dirent("bad\u0001name"),
      dirent("file.txt", false),
    ]
    const result = await listDirs({ path: "C:\\work" }, { readdir: async () => entries })
    expect(namesOf(result)).toEqual(["b".repeat(255), "keep"])
    expect(result.entries[0]?.path).toBe(`C:\\work\\${"b".repeat(255)}`)
    expect(result.total).toBe(2)
  })

  it("列出来也展不开的名称同样被跳过：末尾的点或空格、Windows 保留设备名", async () => {
    // 这类名称拼成的路径过不了 normalizeDirPath，列出来只会让使用者点到「读取失败」。
    const entries = [dirent("keep"), dirent("a."), dirent("a "), dirent("b. "), dirent("NUL"), dirent("nul.txt"), dirent("COM1")]
    const result = await listDirs({ path: "C:\\work" }, { readdir: async () => entries })
    expect(namesOf(result)).toEqual(["keep"])
    expect(result.total).toBe(1)
  })

  it("目录联接与符号链接不跟出去（Dirent.isDirectory() 为假）", async (context) => {
    const root = makeRoot()
    makeDirs(root, ["real"])
    try {
      symlinkSync(path.join(root, "real"), path.join(root, "link"), "junction")
    } catch (error) {
      context.skip(`本机无法创建目录联接：${error instanceof Error ? error.message : String(error)}`)
    }
    const result = await listDirs({ path: root })
    expect(namesOf(result)).toEqual(["real"])
    expect(result.total).toBe(1)
  })
})

describe("listDirs 分页", () => {
  it("首页 / 中间页 / 末页 / 超出范围", async () => {
    const root = makeRoot()
    makeDirs(root, ["d1", "d2", "d3", "d4", "d5"])

    const first = await listDirs({ path: root, limit: 2 })
    expect(namesOf(first)).toEqual(["d1", "d2"])
    expect(first.total).toBe(5)
    expect(first.nextOffset).toBe(2)

    const middle = await listDirs({ path: root, offset: 2, limit: 2 })
    expect(namesOf(middle)).toEqual(["d3", "d4"])
    expect(middle.nextOffset).toBe(4)

    const last = await listDirs({ path: root, offset: 4, limit: 2 })
    expect(namesOf(last)).toEqual(["d5"])
    expect(last.nextOffset).toBeNull()

    const beyond = await listDirs({ path: root, offset: 99, limit: 2 })
    expect(beyond.entries).toEqual([])
    expect(beyond.total).toBe(5)
    expect(beyond.nextOffset).toBeNull()
  })

  it("limit 缺省取默认值，超过默认值按上限截断", async () => {
    const entries = Array.from({ length: DAEMON_LIST_DIRS_PAGE + 100 }, (_, index) => dirent(`n${String(index).padStart(3, "0")}`))
    const result = await listDirs({ path: "C:\\many" }, { readdir: async () => entries })
    expect(result.entries).toHaveLength(DAEMON_LIST_DIRS_PAGE)
    expect(result.total).toBe(DAEMON_LIST_DIRS_PAGE + 100)
    expect(result.nextOffset).toBe(DAEMON_LIST_DIRS_PAGE)

    const capped = await listDirs({ path: "C:\\many", offset: DAEMON_LIST_DIRS_PAGE, limit: DAEMON_LIST_DIRS_PAGE * 5 }, { readdir: async () => entries })
    expect(capped.entries).toHaveLength(100)
    expect(capped.nextOffset).toBeNull()
  })

  it("offset / limit 非法回 daemon_failed 且不读文件系统", async () => {
    let reads = 0
    const options = {
      readdir: async () => {
        reads += 1
        return []
      },
    }
    const invalid = [
      { path: "C:\\x", offset: -1 },
      { path: "C:\\x", offset: 1.5 },
      { path: "C:\\x", offset: Number.NaN },
      { path: "C:\\x", offset: Number.POSITIVE_INFINITY },
      { path: "C:\\x", offset: "1" },
      { path: "C:\\x", limit: 0 },
      { path: "C:\\x", limit: -2 },
      { path: "C:\\x", limit: 1.5 },
      { path: "C:\\x", limit: null },
    ]
    for (const params of invalid) {
      await expect(listDirs(params, options), JSON.stringify(params)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.FAILED })
    }
    expect(reads).toBe(0)

    // 参数不是对象：同样是请求本身有问题，不是路径问题。
    await expect(listDirs(null, options)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.FAILED })
    await expect(listDirs("C:\\x", options)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.FAILED })
  })
})

describe("listDirs 错误映射", () => {
  it("非法路径一律回 daemon_invalid_path，不碰文件系统", async () => {
    let reads = 0
    const options = {
      readdir: async () => {
        reads += 1
        return []
      },
    }
    const invalid = ["relative", "C:\\a\\..\\b", "C:\\a\\.\\b", "C:\\\\a", "\\\\server\\share", "\\\\.\\C:\\x", "C:\\a:b", "/home/../x"]
    for (const value of invalid) {
      await expect(listDirs({ path: value }, options), value).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.INVALID_PATH })
    }
    // 缺 path 也不能当成「列盘符」。
    await expect(listDirs({}, options)).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.INVALID_PATH })
    expect(reads).toBe(0)
  })

  it("目录不存在回 daemon_not_found", async () => {
    const root = makeRoot()
    await expect(listDirs({ path: path.join(root, "missing") })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.NOT_FOUND })
    // 中间某级是文件：同样是不存在。
    writeFileSync(path.join(root, "file.txt"), "x")
    await expect(listDirs({ path: path.join(root, "file.txt", "child") })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.NOT_FOUND })
  })

  it("ENOENT / ENOTDIR / EACCES / EPERM / ENAMETOOLONG / 其它分别映射到协议里的错误码", async () => {
    const readdir = (code: string) => async () => {
      throw fsError(code)
    }
    const cases: [string, string][] = [
      ["ENOENT", DAEMON_RPC_ERROR.NOT_FOUND],
      ["ENOTDIR", DAEMON_RPC_ERROR.NOT_FOUND],
      ["EACCES", DAEMON_RPC_ERROR.ACCESS_DENIED],
      ["EPERM", DAEMON_RPC_ERROR.ACCESS_DENIED],
      ["ENAMETOOLONG", DAEMON_RPC_ERROR.INVALID_PATH],
      ["EIO", DAEMON_RPC_ERROR.FAILED],
    ]
    for (const [code, expected] of cases) {
      await expect(listDirs({ path: "C:\\work" }, { readdir: readdir(code) }), code).rejects.toMatchObject({ code: expected })
    }
  })

  it("条目总数超过上限回 daemon_too_large", async () => {
    const entries = Array.from({ length: DAEMON_LIST_DIRS_MAX_ENTRIES + 1 }, (_, index) => dirent(`d${index}`))
    await expect(listDirs({ path: "C:\\huge" }, { readdir: async () => entries })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.TOO_LARGE })
    // 刚好等于上限仍然可以列出（只是会被分页）。
    const exact = entries.slice(1)
    const result = await listDirs({ path: "C:\\huge" }, { readdir: async () => exact })
    expect(result.total).toBe(DAEMON_LIST_DIRS_MAX_ENTRIES)
    expect(result.entries).toHaveLength(DAEMON_LIST_DIRS_PAGE)
  })
})

describe("listDirs 单帧守护", () => {
  function longNames(count: number): string[] {
    return Array.from({ length: count }, (_, index) => `directory-${String(index).padStart(2, "0")}-${"x".repeat(20)}`)
  }

  it("结果超过上限时从末尾裁条目，并回退 nextOffset 保证续页不丢不重", async () => {
    const names = longNames(20)
    const readdir = async () => names.map((name) => dirent(name))
    const maxFrameBytes = 400

    const result = await listDirs({ path: "C:\\many" }, { readdir, maxFrameBytes })
    expect(result.entries.length).toBeGreaterThan(0)
    expect(result.entries.length).toBeLessThan(names.length)
    expect(Buffer.byteLength(JSON.stringify(result), "utf8")).toBeLessThanOrEqual(maxFrameBytes)
    expect(result.total).toBe(names.length)
    expect(result.nextOffset).toBe(result.entries.length)

    const next = await listDirs({ path: "C:\\many", offset: result.nextOffset as number }, { readdir, maxFrameBytes })
    expect(next.entries[0]?.name).toBe(names[result.entries.length])
  })

  it("上限小到一条都放不下时也至少保留一条", async () => {
    const result = await listDirs({ path: "C:\\many" }, { readdir: async () => [dirent("a".repeat(200))], maxFrameBytes: 16 })
    expect(result.entries).toHaveLength(1)
    expect(result.total).toBe(1)
  })

  it("没有超过上限时原样返回", async () => {
    const names = longNames(3)
    const readdir = async () => names.map((name) => dirent(name))
    const result = await listDirs({ path: "C:\\many" }, { readdir })
    expect(namesOf(result)).toEqual(names)
    expect(result.nextOffset).toBeNull()
  })
})

describe("listDirs 日志", () => {
  it("成功时只记一条不含目录内容的日志（条数与耗时）", async () => {
    const log = createMemoryLogger()
    const root = makeRoot()
    makeDirs(root, ["secret-project"])
    await listDirs({ path: root }, { log })
    expect(log.lines).toHaveLength(1)
    expect(log.lines[0]).toMatch(/entries=1/)
    expect(log.lines[0]).toMatch(/耗时=\d+ms/)
    expect(log.lines[0]).not.toContain("secret-project")
    expect(log.lines[0]).not.toContain(root)
  })

  it("失败时不记目录内容", async () => {
    const log = createMemoryLogger()
    await expect(listDirs({ path: "C:\\secret-project\\..\\x" }, { log })).rejects.toMatchObject({ code: DAEMON_RPC_ERROR.INVALID_PATH })
    expect(log.lines.every((line) => !line.includes("secret-project"))).toBe(true)
  })
})
