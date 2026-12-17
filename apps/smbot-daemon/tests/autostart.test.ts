/** 自启动：只验证命令串与 reg.exe 参数，注入执行器，不真的改注册表。 */
import { describe, expect, it } from "vitest"
import { AUTOSTART_KEY, AUTOSTART_VALUE_NAME, autostartCommand, isAutostartEnabled, readAutostart, setAutostart } from "../src/autostart.js"

const EXE = "C:\\Users\\tester\\AppData\\Local\\ServiceManagerBot\\daemon\\smbot-daemon-run.exe"

function recorder(status = 0, stdout = "", stderr = "") {
  const calls: string[][] = []
  return {
    calls,
    run: (args: readonly string[]) => {
      calls.push([...args])
      return { status, stdout, stderr }
    },
  }
}

describe("autostartCommand", () => {
  it("exe 路径加引号后跟 run", () => {
    expect(autostartCommand(EXE)).toBe(`"${EXE}" run`)
  })

  it("空路径报错", () => {
    expect(() => autostartCommand("  ")).toThrow(/缺少程序路径/)
  })
})

describe("setAutostart", () => {
  it("开启时写 HKCU Run", () => {
    const { calls, run } = recorder()
    setAutostart(true, EXE, { platform: "win32", run })
    expect(calls).toEqual([
      ["add", AUTOSTART_KEY, "/v", AUTOSTART_VALUE_NAME, "/t", "REG_SZ", "/d", `"${EXE}" run`, "/f"],
    ])
  })

  it("关闭时删值；值不存在不算错误", () => {
    const { calls, run } = recorder(1, "", "ERROR: The system was unable to find the specified registry key or value.")
    setAutostart(false, EXE, { platform: "win32", run })
    expect(calls[0]).toEqual(["delete", AUTOSTART_KEY, "/v", AUTOSTART_VALUE_NAME, "/f"])
  })

  it("其它删除失败仍报错", () => {
    const run = () => ({ status: 1, stdout: "", stderr: "access denied" })
    expect(() => setAutostart(false, EXE, { platform: "win32", run })).toThrow(/删除自启动项失败/)
  })

  it("非 Windows 平台明确报「暂不支持」", () => {
    expect(() => setAutostart(true, EXE, { platform: "linux" })).toThrow(/不支持/)
  })
})

describe("readAutostart", () => {
  it("解析 reg query 输出", () => {
    const stdout = `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    ${AUTOSTART_VALUE_NAME}    REG_SZ    ${`"${EXE}" run`}\r\n\r\n`
    expect(readAutostart({ platform: "win32", run: () => ({ status: 0, stdout, stderr: "" }) })).toBe(`"${EXE}" run`)
    expect(isAutostartEnabled({ platform: "win32", run: () => ({ status: 0, stdout, stderr: "" }) })).toBe(true)
  })

  it("值不存在时为 null", () => {
    expect(readAutostart({ platform: "win32", run: () => ({ status: 1, stdout: "", stderr: "" }) })).toBeNull()
    expect(readAutostart({ platform: "linux" })).toBeNull()
  })
})
